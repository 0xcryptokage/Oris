use std::{
    cmp::Ordering,
    fs, io,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tokio::{sync::watch, time::sleep};

use super::{
    ForecastState, Point,
    coinbase::History,
    direction::{CANDLE_MS, Frame, STEP_MS},
    signals,
};
use crate::CoinGecko;

const WINDOW_MS: u64 = 300_000;
const PREPARE_MS: u64 = 30_000;
const OPENING_GRACE_MS: u64 = 12_000;
const PUBLISH_RESERVE_MS: u64 = 250;
const CLOSING_GRACE_MS: u64 = 20_000;
const FILE: &str = "data/btc-forecast-window.json";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Projection {
    starts_at: u64,
    knots: Vec<Point>,
    #[serde(default)]
    model: Algorithm,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Algorithm {
    #[default]
    Ridge,
    Xgboost,
    #[serde(rename = "xgboost-gecko-v1")]
    GeckoPath,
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

pub(super) async fn publish(
    state: ForecastState,
    locked: watch::Sender<ForecastRecord>,
    client: CoinGecko,
) {
    let mut hourly = signals::Hourly::default();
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
        let deadline = starts_at + OPENING_GRACE_MS;
        let subscription = (clock_ms() < deadline).then(|| state.trades.subscribe());
        let warm_budget = fetch_budget(starts_at);
        let mut warmed = if warm_budget.is_zero() {
            Vec::new()
        } else {
            signals::orca_bars(&client, starts_at, warm_budget).await
        };
        sleep_until(starts_at).await;

        let mut published = false;
        if subscription.is_some() && clock_ms() < deadline {
            let mut frame =
                signals::load(&client, &mut hourly, starts_at, fetch_budget(deadline)).await;
            let mut retried = false;
            while clock_ms() < deadline {
                let anchor = state.history.borrow().closing_at(starts_at);
                if let Some(anchor) = anchor {
                    let swaps = state.trades.swaps_before(starts_at);
                    let mut projection = project(starts_at, anchor, swaps, &frame);
                    if projection.is_none() && !warmed.is_empty() {
                        signals::merge_orca(&mut frame, std::mem::take(&mut warmed), Vec::new());
                        projection = project(starts_at, anchor, swaps, &frame);
                    }
                    if let Some(projection) = projection {
                        publish_projection(&state, &locked, projection);
                        published = true;
                        break;
                    }

                    // Only the primary bars can be indispensable here. Keep
                    // the inputs already received and bound the retry by the
                    // actual time remaining before this opening expires.
                    if !retried && !fetch_budget(deadline).is_zero() {
                        retried = true;
                        let orca =
                            signals::orca_bars(&client, starts_at, fetch_budget(deadline)).await;
                        signals::merge_orca(&mut frame, Vec::new(), orca);
                        continue;
                    }
                }
                sleep(Duration::from_millis(100)).await;
            }
        }
        if !published {
            tracing::warn!(
                starts_at,
                opening_price_available = state.history.borrow().closing_at(starts_at).is_some(),
                "BTC forecast opening deadline missed"
            );
            // Allow remaining time for the previous forecast's close without
            // putting settlement in front of the next forecast publication.
            settle_due(&state, &locked).await;
        }
        starts_at = opening(clock_ms().max(starts_at)) + WINDOW_MS;
    }
}

fn fetch_budget(deadline: u64) -> Duration {
    Duration::from_millis(deadline.saturating_sub(clock_ms().saturating_add(PUBLISH_RESERVE_MS)))
}

fn publish_projection(
    state: &ForecastState,
    locked: &watch::Sender<ForecastRecord>,
    projection: Projection,
) {
    let mut record = locked.borrow().clone();
    if let Some(ends_at) = record.pending().map(|prior| prior.starts_at + WINDOW_MS)
        && ends_at <= projection.starts_at
    {
        let close = if ends_at == projection.starts_at {
            projection.knots.first().copied()
        } else {
            state.history.borrow().closing_at(ends_at)
        };
        record.settle(close);
    }
    record.projection = Some(projection);
    commit(locked, record);
}

async fn settle_due(state: &ForecastState, locked: &watch::Sender<ForecastRecord>) {
    let mut record = locked.borrow().clone();
    let Some(ends_at) = record
        .pending()
        .map(|projection| projection.starts_at + WINDOW_MS)
    else {
        return;
    };
    let time = clock_ms();
    if time < ends_at {
        return;
    }
    let deadline = ends_at + CLOSING_GRACE_MS;
    let close = loop {
        let close = state.history.borrow().closing_at(ends_at);
        if close.is_some() || clock_ms() >= deadline {
            break close;
        }
        sleep(Duration::from_millis(250)).await;
    };
    record.settle(close);
    commit(locked, record);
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

fn project(
    starts_at: u64,
    anchor: Point,
    streamed: [Option<Point>; 3],
    frame: &Frame,
) -> Option<Projection> {
    if anchor.time > starts_at {
        return None;
    }
    let path = frame.path(starts_at, streamed)?;
    let mut knots = vec![Point {
        time: starts_at,
        price: anchor.price,
    }];
    knots.extend(path.iter().enumerate().map(|(index, log_return)| Point {
        time: starts_at + (index as u64 + 1) * STEP_MS,
        price: anchor.price * log_return.exp(),
    }));
    let projection = Projection {
        starts_at,
        knots,
        model: Algorithm::GeckoPath,
    };
    valid(&projection).then_some(projection)
}

fn valid(projection: &Projection) -> bool {
    let step = match projection.model {
        Algorithm::Ridge | Algorithm::Xgboost => CANDLE_MS,
        Algorithm::GeckoPath => STEP_MS,
    };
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
    use crate::forecast::direction::Bar;

    fn projection(starts_at: u64, predicted: f64) -> Projection {
        let step = STEP_MS;
        let knots = (0..=WINDOW_MS / step)
            .map(|index| Point {
                time: starts_at + index * step,
                price: if index == 0 { 100.0 } else { predicted },
            })
            .collect();
        Projection {
            starts_at,
            knots,
            model: Algorithm::GeckoPath,
        }
    }

    #[test]
    fn restores_the_prior_15_second_model_without_resetting_the_tally() {
        let start = opening(clock_ms());
        let mut old = projection(start, 101.0);
        old.knots = old.knots.into_iter().step_by(15).collect();
        assert!(!valid(&old));
        old.model = Algorithm::Xgboost;
        let record = ForecastRecord {
            projection: Some(old),
            tally: Tally {
                wins: 2,
                losses: 1,
                last_scored_opening: Some(start - WINDOW_MS),
            },
        };
        let mut restored = decode_record(&serde_json::to_vec(&record).unwrap(), start).unwrap();
        assert_eq!(restored.pending().unwrap().knots.len(), 21);
        restored.settle(Some(Point {
            time: start + WINDOW_MS - 1,
            price: 102.0,
        }));
        assert_eq!(restored.win_rate(), Some(0.75));
        restored.projection = Some(projection(start + WINDOW_MS, 98.0));
        assert_eq!(restored.pending().unwrap().knots.len(), 301);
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
        let frame = Frame {
            bitcoin: vec![],
            pools: [
                vec![
                    Bar {
                        end: start / 1000 - 30,
                        close: 100_000.0,
                        volume: 1.0,
                    },
                    Bar {
                        end: start / 1000 + 15,
                        close: 1.0,
                        volume: 1.0,
                    },
                ],
                vec![],
                vec![],
            ],
            flow: None,
        };
        let window = project(start, anchor, [Some(swap), None, None], &frame).unwrap();
        assert_eq!(window.model, Algorithm::GeckoPath);
        assert_eq!(window.knots.len(), 301);
        assert!(
            window
                .knots
                .windows(2)
                .all(|pair| pair[1].time - pair[0].time == 1_000)
        );
        assert_eq!(window.knots[0].time, start);
        assert_eq!(window.knots[0].price, anchor.price);
        let close = window.knots.last().unwrap();
        assert_eq!(close.time, start + WINDOW_MS);
        assert_ne!(close.price, anchor.price);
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
        let before = project(start, anchor, [None; 3], &frame).unwrap();
        let after = project(start, anchor, [Some(late_swap), None, None], &frame).unwrap();
        assert_eq!(
            before.knots.last().unwrap().price,
            after.knots.last().unwrap().price
        );
        assert!(project(start, late_swap, [None; 3], &frame).is_none());
    }
}
