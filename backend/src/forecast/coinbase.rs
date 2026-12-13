use std::{collections::BTreeMap, time::Duration};

use serde::{Deserialize, Serialize};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::{
    sync::watch,
    time::{Instant, MissedTickBehavior, interval},
};

use super::Point;

const PRODUCT: &str = "https://api.exchange.coinbase.com/products/BTC-USD";
const HISTORY_MS: u64 = 300_000;
const SAMPLE_MS: u64 = 500;

#[derive(Clone, Default, Serialize)]
pub(super) struct History {
    spot: Option<Point>,
    history: Vec<Point>,
    #[serde(skip)]
    candle_count: usize,
}

impl History {
    pub(super) fn opening_at(&self, time: u64) -> Option<Point> {
        // Wait for a trade snapshot spanning the boundary to capture the last opening-side trade.
        if self.spot?.time < time {
            return None;
        }
        self.history[self.candle_count..]
            .iter()
            .rev()
            .copied()
            .find(|trade| trade.time <= time && time - trade.time <= 15_000)
    }

    pub(super) fn closing_at(&self, time: u64) -> Option<Point> {
        self.opening_at(time).or_else(|| {
            self.history[..self.candle_count]
                .iter()
                .copied()
                .find(|candle| candle.time == time)
        })
    }
}

#[derive(Deserialize)]
struct Trade {
    time: String,
    price: String,
    trade_id: u64,
}

pub(super) fn history() -> watch::Receiver<History> {
    let (updates, receiver) = watch::channel(History::default());
    match reqwest::Client::builder()
        .user_agent("Oris market data")
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(client) => {
            tokio::spawn(refresh(client, updates));
        }
        Err(error) => tracing::warn!(%error, "could not create Coinbase history client"),
    }
    receiver
}

async fn refresh(client: reqwest::Client, updates: watch::Sender<History>) {
    let mut tick = interval(Duration::from_secs(5));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut samples = BTreeMap::<u64, (Point, u64)>::new();
    let mut candles = Vec::<Point>::new();
    let mut next_candles = Instant::now();
    let mut spot = None;
    while !updates.is_closed() {
        tick.tick().await;
        let ms = unix_ms(OffsetDateTime::now_utc()).unwrap_or_default();
        let cutoff = ms.saturating_sub(HISTORY_MS);
        let backfill = async {
            if Instant::now() < next_candles {
                return None;
            }
            next_candles = Instant::now() + Duration::from_secs(60);
            match load_candles(&client, cutoff, ms).await {
                Ok(candles) => Some(candles),
                Err(error) => {
                    tracing::debug!(%error, "could not refresh Coinbase candles");
                    None
                }
            }
        };
        let (recent, backfill) = tokio::join!(load_trades(&client), backfill);
        if let Some(backfill) = backfill {
            candles = backfill;
        }
        match recent {
            Ok(trades) => {
                for trade in trades {
                    let Some(point) = trade.point() else {
                        continue;
                    };
                    if point.time < cutoff || point.time > ms + 7_000 {
                        continue;
                    }
                    let sample = (point, trade.trade_id);
                    let bucket = samples.entry(point.time / SAMPLE_MS).or_insert(sample);
                    if is_newer(sample, *bucket) {
                        *bucket = sample;
                    }
                    if spot.is_none_or(|previous| is_newer(sample, previous)) {
                        spot = Some(sample);
                    }
                }
            }
            Err(error) => tracing::debug!(%error, "could not refresh Coinbase trades"),
        }
        samples.retain(|_, (point, _)| point.time >= cutoff);
        let first_trade = samples
            .first_key_value()
            .map_or(u64::MAX, |(_, (point, _))| point.time);
        let mut history: Vec<_> = candles
            .iter()
            .copied()
            .filter(|point| point.time >= cutoff && point.time < first_trade)
            .collect();
        let candle_count = history.len();
        history.extend(samples.values().map(|(point, _)| *point));
        // Leave the last observed trade time intact even if the latest upstream fetch fails.
        updates.send_replace(History {
            spot: spot.map(|(point, _)| point),
            history,
            candle_count,
        });
    }
}

fn is_newer((point, id): (Point, u64), (current, current_id): (Point, u64)) -> bool {
    (point.time, id) > (current.time, current_id)
}

impl Trade {
    fn point(&self) -> Option<Point> {
        let time = unix_ms(OffsetDateTime::parse(&self.time, &Rfc3339).ok()?)?;
        let price: f64 = self.price.parse().ok()?;
        (price.is_finite() && price > 0.0).then_some(Point { time, price })
    }
}

fn unix_ms(time: OffsetDateTime) -> Option<u64> {
    (time.unix_timestamp_nanos() / 1_000_000).try_into().ok()
}

async fn load_trades(client: &reqwest::Client) -> reqwest::Result<Vec<Trade>> {
    client
        .get(format!("{PRODUCT}/trades"))
        .query(&[("limit", "1000")])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await
}

async fn load_candles(
    client: &reqwest::Client,
    cutoff: u64,
    ms: u64,
) -> reqwest::Result<Vec<Point>> {
    // Coinbase accepts ISO 8601 ranges. The interval includes the preceding minute's close.
    let to_iso = |time| {
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(time) * 1_000_000)
            .expect("current timestamps are in range")
            .format(&Rfc3339)
            .expect("current timestamps are representable in UTC")
    };
    let rows: Vec<(u64, f64, f64, f64, f64, f64)> = client
        .get(format!("{PRODUCT}/candles"))
        .query(&[
            ("granularity", "60".to_owned()),
            ("start", to_iso(cutoff.saturating_sub(60_000))),
            ("end", to_iso(ms)),
        ])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let mut points: Vec<_> = rows
        .into_iter()
        .filter_map(|(time, _, _, _, price, _)| {
            let time = time.checked_add(60)?.checked_mul(1000)?;
            (time <= ms && price.is_finite() && price > 0.0).then_some(Point { time, price })
        })
        .collect();
    points.sort_by_key(|point| point.time);
    points.dedup_by_key(|point| point.time);
    Ok(points)
}
