use serde::Serialize;

pub(super) const STEP: u64 = 15;
pub(super) const MAX_CANDLE_AGE: u64 = 120;
const HORIZON: usize = 20;
const MIN_WINDOWS: usize = 24;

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
    pub lower_multiplier: f64,
    pub upper_multiplier: f64,
}

pub(super) fn fit(candles: &[Candle], time: u64) -> Option<Vec<Projection>> {
    let candles = &candles[..candles.partition_point(|candle| candle.end <= time)];
    if time - candles.last()?.end >= MAX_CANDLE_AGE {
        return None;
    }

    // Sample complete, nonoverlapping five-minute returns from newest to oldest.
    let mut boundaries = candles.iter().rev().step_by(HORIZON);
    let mut newer = boundaries.next()?;
    let mut moves = Vec::new();
    for older in boundaries {
        if newer.end - older.end == STEP * HORIZON as u64 {
            moves.push((newer.close.ln() - older.close.ln()).abs());
        }
        newer = older;
    }
    if moves.len() < MIN_WINDOWS {
        return None;
    }

    // Use the empirical 80th percentile of absolute moves. The opening price
    // anchors the center because the directional models failed the replays.
    moves.sort_unstable_by(f64::total_cmp);
    let five_minute_move = moves[(moves.len() * 4).div_ceil(5) - 1];
    Some(
        (1..=HORIZON)
            .map(|step| {
                let spread = five_minute_move * (step as f64 / HORIZON as f64).sqrt();
                Projection {
                    offset_ms: STEP * step as u64 * 1_000,
                    multiplier: 1.0,
                    lower_multiplier: (-spread).exp(),
                    upper_multiplier: spread.exp(),
                }
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anchors_the_center_and_scales_the_range_from_recent_moves() {
        let candles: Vec<_> = (1..=960)
            .map(|index| Candle {
                end: index * STEP,
                close: 47_000.0 * (0.0001 * index as f64).exp(),
            })
            .collect();
        let time = candles.last().unwrap().end;
        let path = fit(&candles, time).unwrap();
        assert_eq!(path.len(), HORIZON);
        assert_eq!(path[0].offset_ms, 15_000);
        let last = path.last().unwrap();
        assert_eq!(last.offset_ms, 300_000);
        assert!(path.iter().all(|point| point.multiplier == 1.0));
        assert!((last.upper_multiplier - 0.002_f64.exp()).abs() < 1e-12);
        assert!((last.upper_multiplier * last.lower_multiplier - 1.0).abs() < 1e-12);
        assert!(path[0].upper_multiplier < last.upper_multiplier);
        assert!(fit(&candles, time + MAX_CANDLE_AGE).is_none());
        assert!(fit(&candles[candles.len() - 480..], time).is_none());
    }
}
