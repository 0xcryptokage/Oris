use serde::Serialize;

pub(super) const STEP: u64 = 15;
pub(super) const MAX_CANDLE_AGE: u64 = 120;
pub(super) const HORIZON: usize = 20;
const LOOKBACK: usize = 20;
const SCENARIOS: usize = 32;
const MIN_SCENARIOS: usize = 16;

#[derive(Clone, Copy)]
pub(super) struct Candle {
    pub end: u64,
    pub close: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Projection {
    pub offset_ms: u64,
    pub multiplier: f64,
}

#[derive(Clone, Copy)]
struct Conditions {
    minute: f64,
    five_minutes: f64,
    volatility: f64,
}

impl Conditions {
    fn from_candles(candles: &[Candle]) -> Self {
        let last = candles.len() - 1;
        let variance = candles
            .windows(2)
            .map(|pair| (pair[1].close / pair[0].close).ln().powi(2))
            .sum::<f64>()
            / last as f64;
        Self {
            minute: (candles[last].close / candles[last - 4].close).ln(),
            five_minutes: (candles[last].close / candles[0].close).ln(),
            volatility: variance.sqrt().max(0.000_05),
        }
    }

    fn distance(self, candidate: Self) -> f64 {
        let scale = self.volatility.max(candidate.volatility);
        ((self.minute - candidate.minute) / (2.0 * scale)).powi(2)
            + ((self.five_minutes - candidate.five_minutes) / (20.0_f64.sqrt() * scale)).powi(2)
            + (self.volatility / candidate.volatility).ln().powi(2)
    }
}

fn contiguous(candles: &[Candle]) -> bool {
    candles
        .windows(2)
        .all(|pair| pair[1].end - pair[0].end == STEP)
}

pub(super) fn fit(candles: &[Candle], time: u64) -> Option<Vec<Projection>> {
    let candles = &candles[..candles.partition_point(|candle| candle.end <= time)];
    let current = candles.get(candles.len().checked_sub(LOOKBACK + 1)?..)?;
    if !contiguous(current) || time - current.last()?.end >= MAX_CANDLE_AGE {
        return None;
    }
    let conditions = Conditions::from_candles(current);
    let historical_end = candles.len().checked_sub(LOOKBACK + 2 + HORIZON)?;
    let mut analogues = Vec::new();
    // Nonoverlapping future segments. Leave the current feature window out of training.
    for index in (LOOKBACK..=historical_end).step_by(HORIZON) {
        let example = &candles[index - LOOKBACK..index + HORIZON + 1];
        if contiguous(example) {
            let candidate = Conditions::from_candles(&example[..=LOOKBACK]);
            analogues.push((conditions.distance(candidate), index, candidate.volatility));
        }
    }
    analogues.sort_by(|a, b| a.0.total_cmp(&b.0));
    analogues.truncate(SCENARIOS);
    if analogues.len() < MIN_SCENARIOS {
        return None;
    }
    let paths: Vec<[f64; HORIZON]> = analogues
        .into_iter()
        .map(|(_, index, volatility)| {
            let scale = (conditions.volatility / volatility).clamp(0.5, 2.0);
            std::array::from_fn(|step| {
                (candles[index + step + 1].close / candles[index].close).powf(scale)
            })
        })
        .collect();
    Some(
        (0..HORIZON)
            .map(|index| {
                let mut values: Vec<_> = paths.iter().map(|path| path[index]).collect();
                values.sort_by(f64::total_cmp);
                let mid = values.len() / 2;
                Projection {
                    offset_ms: STEP * (index as u64 + 1) * 1_000,
                    multiplier: (values[(values.len() - 1) / 2] + values[mid]) / 2.0,
                }
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forecasts_relative_prices_for_five_minutes_and_rejects_missing_candles() {
        let mut candles: Vec<_> = (1..=960)
            .map(|index| Candle {
                end: index * STEP,
                close: 47_000.0,
            })
            .collect();
        let end = candles.last().unwrap().end;
        let forecast = fit(&candles, end).unwrap();
        assert_eq!(forecast.len(), 20);
        assert_eq!(forecast[0].offset_ms, 15_000);
        assert_eq!(forecast.last().unwrap().offset_ms, 300_000);
        assert!(forecast.iter().all(|point| point.multiplier == 1.0));
        assert!(fit(&candles, end + 65).is_some());
        assert!(fit(&candles, end + MAX_CANDLE_AGE).is_none());
        candles.remove(958);
        assert!(fit(&candles, end).is_none());
    }
}
