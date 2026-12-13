use std::{
    cmp::Ordering,
    fs, io,
    path::Path,
    sync::LazyLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tokio::{sync::watch, time::sleep};

use super::{ForecastInputs, ForecastState, Point, coinbase::History};

const WINDOW_MS: u64 = 300_000;
const PREPARE_MS: u64 = 30_000;
const OPENING_GRACE_MS: u64 = 12_000;
const CLOSING_GRACE_MS: u64 = 20_000;
const FILE: &str = "data/btc-forecast-window.json";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Projection {
    starts_at: u64,
    knots: Vec<Point>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(super) struct ForecastRecord {
    projection: Option<Projection>,
    tally: Tally,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Tally {
    wins: u64,
    losses: u64,
    last_scored_opening: Option<u64>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SavedForecast {
    Record(ForecastRecord),
    Projection(Projection),
}

impl ForecastRecord {
    fn pending(&self) -> Option<&Projection> {
        self.projection.as_ref().filter(|projection| {
            self.tally
                .last_scored_opening
                .is_none_or(|scored| projection.starts_at > scored)
        })
    }

    fn settle(&mut self, close: Option<Point>) {
        let Some(projection) = self.pending() else {
            return;
        };
        let starts_at = projection.starts_at;
        let opening_price = projection.knots[0].price;
        let predicted = projection
            .knots
            .last()
            .unwrap()
            .price
            .total_cmp(&opening_price);
        if let Some(close) = close {
            let actual = close.price.total_cmp(&opening_price);
            match (predicted, actual) {
                (Ordering::Equal, _) | (_, Ordering::Equal) => {}
                (predicted, actual) if predicted == actual => self.tally.wins += 1,
                _ => self.tally.losses += 1,
            }
        }
        self.tally.last_scored_opening = Some(starts_at);
    }

    fn win_rate(&self) -> Option<f64> {
        let scored = self.tally.wins as f64 + self.tally.losses as f64;
        (scored > 0.0).then(|| self.tally.wins as f64 / scored)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Round {
    starts_at: u64,
    ends_at: u64,
    server_time: u64,
    opening_price: Option<f64>,
    forecast: Option<Projection>,
    win_rate: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    step_seconds: u64,
    lag_seconds: u64,
    center: f64,
    scale: f64,
    weights: Vec<Weight>,
}

#[derive(Deserialize)]
struct Weight {
    intercept: f64,
    slope: f64,
}

static MODEL: LazyLock<Model> = LazyLock::new(|| {
    serde_json::from_str(include_str!("cbbtc-weights.json"))
        .expect("cbBTC model must contain valid weights")
});

fn clock_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn opening(time: u64) -> u64 {
    time / WINDOW_MS * WINDOW_MS
}

pub(super) fn current(locked: &watch::Receiver<ForecastRecord>, history: &History) -> Round {
    let server_time = clock_ms();
    let starts_at = opening(server_time);
    let record = locked.borrow();
    let forecast = record
        .projection
        .as_ref()
        .filter(|value| value.starts_at == starts_at);
    let opening_price = forecast
        .and_then(|projection| projection.knots.first().copied())
        .or_else(|| history.closing_at(starts_at))
        .map(|opening| opening.price);
    Round {
        starts_at,
        ends_at: starts_at + WINDOW_MS,
        server_time,
        opening_price,
        forecast: forecast.cloned(),
        win_rate: record.win_rate(),
    }
}

pub(super) async fn publish(state: ForecastState, locked: watch::Sender<ForecastRecord>) {
    settle_due(&state, &locked).await;
    let time = clock_ms();
    let mut starts_at = opening(time);
    if time >= starts_at + OPENING_GRACE_MS
        || locked
            .borrow()
            .projection
            .as_ref()
            .is_some_and(|window| window.starts_at == starts_at)
    {
        starts_at += WINDOW_MS;
    }

    loop {
        sleep_until(starts_at.saturating_sub(PREPARE_MS)).await;
        let swaps = (clock_ms() < starts_at + OPENING_GRACE_MS).then(|| {
            state.update.notify_one();
            state.trades.subscribe()
        });
        sleep_until(starts_at).await;
        let closing = settle_due(&state, &locked).await;
        let anchor = closing.and_then(|(ends_at, point)| (ends_at == starts_at).then_some(point));
        if swaps.is_some() {
            while clock_ms() < starts_at + OPENING_GRACE_MS {
                if let Some(projection) = read_projection(&state, starts_at, anchor).await {
                    let mut record = locked.borrow().clone();
                    record.projection = Some(projection);
                    commit(&locked, record);
                    break;
                }
                sleep(Duration::from_millis(250)).await;
            }
        }
        starts_at = opening(clock_ms().max(starts_at)) + WINDOW_MS;
    }
}

async fn settle_due(
    state: &ForecastState,
    locked: &watch::Sender<ForecastRecord>,
) -> Option<(u64, Point)> {
    let mut record = locked.borrow().clone();
    let ends_at = record.pending()?.starts_at + WINDOW_MS;
    let time = clock_ms();
    if time < ends_at {
        return None;
    }
    let deadline = if time - ends_at < WINDOW_MS {
        (ends_at + CLOSING_GRACE_MS).max(time + 7_000)
    } else {
        ends_at + CLOSING_GRACE_MS
    };
    let close = loop {
        let close = state.history.borrow().closing_at(ends_at);
        if close.is_some() || clock_ms() >= deadline {
            break close;
        }
        sleep(Duration::from_millis(250)).await;
    };
    record.settle(close);
    commit(locked, record);
    close.map(|point| (ends_at, point))
}

fn commit(locked: &watch::Sender<ForecastRecord>, record: ForecastRecord) {
    if let Err(error) = save(&record) {
        tracing::warn!(%error, "could not save BTC forecast record");
    }
    locked.send_replace(record);
}

async fn sleep_until(time: u64) {
    while clock_ms() < time {
        sleep(Duration::from_millis(time.saturating_sub(clock_ms()))).await;
    }
}

async fn read_projection(
    state: &ForecastState,
    starts_at: u64,
    anchor: Option<Point>,
) -> Option<Projection> {
    let candles = state.candles.read().await;
    let Some(inputs) = candles
        .as_ref()
        .filter(|inputs| inputs.valid_until > starts_at)
    else {
        state.update.notify_one();
        return None;
    };
    let anchor = anchor.or_else(|| state.history.borrow().opening_at(starts_at))?;
    let swap = state.trades.swap_at(starts_at)?;
    project(starts_at, anchor, swap, inputs)
}

fn project(
    starts_at: u64,
    anchor: Point,
    swap: Point,
    inputs: &ForecastInputs,
) -> Option<Projection> {
    if anchor.time > starts_at || swap.time > starts_at || inputs.valid_until <= starts_at {
        return None;
    }
    let recent = inputs
        .candles
        .iter()
        .rev()
        .find(|candle| candle.end_ms <= starts_at.saturating_sub(MODEL.lag_seconds * 1_000))?;
    let gap = 10_000.0 * (swap.price / recent.close).ln();
    let standardized = (gap - MODEL.center) / MODEL.scale;
    let mut knots = vec![Point {
        time: starts_at,
        price: anchor.price,
    }];
    knots.extend(MODEL.weights.iter().enumerate().map(|(index, weight)| {
        let log_return = (weight.intercept + weight.slope * standardized) / 10_000.0;
        Point {
            time: starts_at + (index as u64 + 1) * MODEL.step_seconds * 1_000,
            price: anchor.price * log_return.exp(),
        }
    }));
    let projection = Projection { starts_at, knots };
    valid(&projection).then_some(projection)
}

fn valid(projection: &Projection) -> bool {
    let step = MODEL.step_seconds * 1_000;
    step > 0
        && (projection.knots.len().saturating_sub(1) as u64) * step == WINDOW_MS
        && projection.knots.iter().enumerate().all(|(i, point)| {
            point.time == projection.starts_at.saturating_add(i as u64 * step)
                && point.price.is_finite()
                && point.price > 0.0
        })
}

pub(super) fn restore() -> ForecastRecord {
    let bytes = match fs::read(FILE) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return ForecastRecord::default(),
        Err(error) => {
            tracing::warn!(%error, "could not read saved BTC forecast window");
            return ForecastRecord::default();
        }
    };
    match decode_record(&bytes, opening(clock_ms())) {
        Ok(record) => record,
        Err(error) => {
            tracing::warn!(%error, "could not decode saved BTC forecasts");
            ForecastRecord::default()
        }
    }
}

fn decode_record(bytes: &[u8], current_opening: u64) -> serde_json::Result<ForecastRecord> {
    let mut record = match serde_json::from_slice(bytes)? {
        SavedForecast::Record(record) => record,
        SavedForecast::Projection(projection) => ForecastRecord {
            projection: Some(projection),
            ..ForecastRecord::default()
        },
    };
    record.projection = record
        .projection
        .filter(|projection| projection.starts_at <= current_opening && valid(projection));
    Ok(record)
}

fn save(record: &ForecastRecord) -> io::Result<()> {
    let path = Path::new(FILE);
    fs::create_dir_all("data")?;
    let temp = path.with_extension("tmp");
    fs::write(&temp, serde_json::to_vec(record)?)?;
    fs::rename(temp, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::forecast::Candle;

    fn projection(starts_at: u64, predicted: f64) -> Projection {
        let step = MODEL.step_seconds * 1_000;
        let knots = (0..=WINDOW_MS / step)
            .map(|index| Point {
                time: starts_at + index * step,
                price: if index == 0 { 100.0 } else { predicted },
            })
            .collect();
        Projection { starts_at, knots }
    }

    #[test]
    fn scores_coinbase_direction_once_and_keeps_counts_private_through_restart() {
        let start = opening(clock_ms());
        let first = projection(start - WINDOW_MS, 102.0);
        let mut record = decode_record(&serde_json::to_vec(&first).unwrap(), start).unwrap();
        assert_eq!(record.win_rate(), None);
        let close = Point {
            time: start - 1,
            price: 101.0,
        };
        record.settle(Some(close));
        assert_eq!(record.win_rate(), Some(1.0));

        let bytes = serde_json::to_vec(&record).unwrap();
        let mut restored = decode_record(&bytes, start).unwrap();
        restored.settle(Some(close));
        assert_eq!(restored.tally.wins, 1);
        restored.projection = Some(projection(start, 97.0));
        restored.settle(Some(Point {
            time: start + WINDOW_MS - 1,
            price: 101.0,
        }));
        assert_eq!(restored.win_rate(), Some(0.5));
        let next = start + WINDOW_MS;
        restored.projection = Some(projection(next, 97.0));
        restored.settle(Some(Point {
            time: next + WINDOW_MS - 1,
            price: 100.0,
        }));
        restored.projection = Some(projection(next + WINDOW_MS, 102.0));
        restored.settle(None);
        assert_eq!(restored.tally.wins, 1);
        assert_eq!(restored.tally.losses, 1);
        assert_eq!(restored.win_rate(), Some(0.5));
        assert!(restored.pending().is_none());
        let (_, published) = watch::channel(restored);
        let round = serde_json::to_value(current(&published, &History::default())).unwrap();
        assert_eq!(round["winRate"], 0.5);
        for field in ["tally", "wins", "losses", "lastScoredOpening"] {
            assert!(round.get(field).is_none());
        }
    }

    #[test]
    fn locks_coinbase_price_at_polymarket_boundary_and_stops_at_the_next_boundary() {
        let start = 1_797_086_400_000;
        assert_eq!(opening(start - 1), start - WINDOW_MS);
        assert_eq!(opening(start + WINDOW_MS - 1), start);
        assert_eq!(opening(start + WINDOW_MS), start + WINDOW_MS);
        let anchor = Point {
            time: start - 20,
            price: 100_000.0,
        };
        let swap = Point {
            time: start - 500,
            price: 100_250.0,
        };
        let inputs = ForecastInputs {
            valid_until: start + 120_000,
            candles: vec![
                Candle {
                    end_ms: start - 30_000,
                    close: 100_000.0,
                },
                Candle {
                    end_ms: start - 15_000,
                    close: 1.0,
                },
            ],
        };
        let window = project(start, anchor, swap, &inputs).unwrap();
        assert_eq!(window.knots[0].time, start);
        assert_eq!(window.knots[0].price, anchor.price);
        let close = window.knots.last().unwrap();
        assert_eq!(close.time, start + WINDOW_MS);
        assert!((close.price - 99_919.14002058806).abs() < 0.000_001);
        let restored: Projection =
            serde_json::from_slice(&serde_json::to_vec(&window).unwrap()).unwrap();
        assert!(
            window
                .knots
                .iter()
                .zip(restored.knots)
                .all(|(before, after)| {
                    before.time == after.time && before.price.to_bits() == after.price.to_bits()
                })
        );
        let late_swap = Point {
            time: start + 1,
            ..swap
        };
        assert!(project(start, anchor, late_swap, &inputs).is_none());
    }
}
