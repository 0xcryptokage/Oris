#[path = "forecast_replay/analogue.rs"]
mod analogue;
#[path = "forecast_replay/range.rs"]
mod range;

use std::io::{self, BufReader, BufWriter};

use serde::Deserialize;

const MODEL_HISTORY: usize = 960;
const TIMING_ASSUMPTIONS: [u64; 3] = [0, 30, 60];

#[derive(Deserialize)]
struct Replay {
    candles: Vec<(u64, f64)>,
    origins: Vec<u64>,
}

#[derive(serde::Serialize)]
struct Prediction {
    analogue: [f64; 5],
    range: [[f64; 2]; 5],
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let replay: Replay = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let candles: Vec<_> = replay
        .candles
        .iter()
        .map(|&(end, close)| range::Candle { end, close })
        .collect();
    let legacy_candles: Vec<_> = replay
        .candles
        .into_iter()
        .map(|(end, close)| analogue::Candle { end, close })
        .collect();

    let predictions: Vec<_> = replay
        .origins
        .into_iter()
        .map(|time| {
            TIMING_ASSUMPTIONS.map(|lag| {
                let end = candles.partition_point(|candle| candle.end <= time.saturating_sub(lag));
                let sample = end.saturating_sub(MODEL_HISTORY)..end;
                let legacy = analogue::fit(&legacy_candles[sample.clone()], time)?;
                let updated = range::fit(&candles[sample], time)?;
                Some(Prediction {
                    analogue: std::array::from_fn(|index| legacy[4 * index + 3].multiplier),
                    range: std::array::from_fn(|index| {
                        let point = &updated[4 * index + 3];
                        debug_assert_eq!(point.offset_ms, 60_000 * (index as u64 + 1));
                        debug_assert_eq!(point.multiplier, 1.0);
                        [point.lower_multiplier, point.upper_multiplier]
                    }),
                })
            })
        })
        .collect();

    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &predictions)?;
    Ok(())
}
