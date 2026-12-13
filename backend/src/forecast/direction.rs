//! Locked one-second forecasts from three CoinGecko-trained XGBoost models.
use std::sync::LazyLock;

use serde::Deserialize;

use super::Point;

#[cfg(test)]
mod tests;

pub(super) const CANDLE_MS: u64 = 15_000;
pub(super) const STEP_MS: u64 = 1_000;
const SECONDS: usize = 300;
const FEATURES: [&str; 23] = [
    "opening_gap",
    "fresh_pools",
    "bitcoin_1h",
    "bitcoin_4h",
    "bitcoin_24h",
    "momentum_30s",
    "agreement_30s",
    "momentum_60s",
    "agreement_60s",
    "momentum_300s",
    "agreement_300s",
    "momentum_900s",
    "agreement_900s",
    "spread",
    "volatility_5m",
    "orca_volume_15s",
    "pressure_15s",
    "orca_volume_60s",
    "pressure_60s",
    "orca_volume_300s",
    "pressure_300s",
    "meteora_volume_5m",
    "zerofi_volume_5m",
];
type Features = [f64; FEATURES.len()];

#[derive(Deserialize)]
struct Model {
    features: Vec<String>,
    direction: Forest,
    magnitude: [Forest; 2],
    trajectory: Vec<VectorTree>,
}

#[derive(Deserialize)]
struct Forest {
    base_margin: f32,
    trees: Vec<Tree>,
}

#[derive(Deserialize)]
struct VectorTree {
    nodes: Tree,
    leaves: Vec<Vec<f32>>,
}

#[derive(Deserialize)]
struct Tree {
    feature: Vec<usize>,
    values: Vec<f32>,
    left: Vec<i32>,
    right: Vec<i32>,
    missing_left: Vec<u8>,
}

static MODEL: LazyLock<Model> = LazyLock::new(|| {
    let model: Model =
        serde_json::from_str(include_str!("gecko-path.json")).expect("valid XGBoost export");
    assert_eq!(model.features, FEATURES);
    model
});

impl Tree {
    fn leaf(&self, features: &Features) -> usize {
        let mut i = 0;
        while self.left[i] >= 0 {
            let value = features[self.feature[i]] as f32;
            let left = if value.is_nan() {
                self.missing_left[i] != 0
            } else {
                value < self.values[i]
            };
            i = if left { self.left[i] } else { self.right[i] } as usize;
        }
        i
    }

    fn predict(&self, features: &Features) -> f32 {
        self.values[self.leaf(features)]
    }
}

impl Forest {
    fn predict(&self, features: &Features) -> f32 {
        self.trees
            .iter()
            .fold(self.base_margin, |sum, tree| sum + tree.predict(features))
    }

    fn is_up(&self, features: &Features) -> bool {
        1.0_f32 / (1.0 + (-self.predict(features)).exp()) >= 0.5
    }
}

impl Model {
    fn project(&self, features: &Features) -> [f64; SECONDS] {
        let side = if self.direction.is_up(features) {
            1.0
        } else {
            -1.0
        };
        let close = side * f64::from(self.magnitude[0].predict(features)).max(0.01);
        let excursion = f64::from(self.magnitude[1].predict(features)).max(0.0);
        let mut shape = [0.0_f32; SECONDS + 1];
        for tree in &self.trajectory {
            let leaf = &tree.leaves[tree.nodes.leaf(features)];
            for (total, value) in shape[1..SECONDS].iter_mut().zip(leaf) {
                *total += value;
            }
        }
        let deviation = smooth(&shape);
        // Predict the scale independently. Dampen very weak or flat shapes.
        let peak = deviation.iter().map(|v| v.abs()).fold(0.02, f64::max);
        std::array::from_fn(|i| {
            let trend = close * (i + 1) as f64 / SECONDS as f64;
            (trend + deviation[i] * excursion / peak) / 10_000.0
        })
    }
}

// Apply the training script's triangular kernel to forecasts alone. Odd
// reflection keeps the opening and closing departures exactly zero.
fn smooth(shape: &[f32; SECONDS + 1]) -> [f64; SECONDS] {
    std::array::from_fn(|i| {
        if i + 1 == SECONDS {
            return 0.0;
        }
        (-8_i32..=8)
            .map(|offset| {
                let j = i as i32 + 1 + offset;
                let v = if j < 0 {
                    -shape[(-j) as usize]
                } else if j as usize > SECONDS {
                    -shape[2 * SECONDS - j as usize]
                } else {
                    shape[j as usize]
                };
                f64::from(v) * f64::from(9 - offset.abs()) / 81.0
            })
            .sum()
    })
}

// Times in a frame are Unix seconds, except for the incoming WebSocket points.
#[derive(Clone, Copy, Deserialize)]
pub(super) struct Bar {
    pub end: u64,
    pub close: f64,
    pub volume: f64,
}

#[derive(Deserialize)]
pub(super) struct Frame {
    pub bitcoin: Vec<(u64, f64)>,
    pub pools: [Vec<Bar>; 3],
    // Per-second buy and sell quantities denominated in cbBTC. Missing pages
    // are distinct from a complete response with no swaps.
    pub flow: Option<Vec<(u64, f64, f64)>>,
}

fn quote(pool: &[Bar], end: u64, active: bool) -> Option<Bar> {
    pool.iter()
        .rev()
        .copied()
        .find(|bar| bar.end <= end && end - bar.end <= 120 && (!active || bar.volume > 0.0))
}

fn median(values: [f64; 3]) -> f64 {
    let mut valid: Vec<_> = values.into_iter().filter(|v| v.is_finite()).collect();
    valid.sort_by(f64::total_cmp);
    match valid.as_slice() {
        [] => f64::NAN,
        [v] | [_, v, _] => *v,
        [a, b] => (a + b) / 2.0,
        _ => unreachable!(),
    }
}

fn volatility(pool: &[Bar], end: u64) -> Option<f64> {
    let mut last = quote(pool, end, true)?.close;
    let mut sum = 0.0;
    for step in 1..=20 {
        let price = quote(pool, end - step * 15, true)?.close;
        sum += (10_000.0 * (price.ln() - last.ln())).powi(2);
        last = price;
    }
    Some(sum.sqrt())
}

impl Frame {
    fn hourly(&self, end: u64) -> f64 {
        self.bitcoin
            .iter()
            .rev()
            .find(|(t, _)| *t <= end && end - t <= 3600)
            .map_or(f64::NAN, |(_, price)| *price)
    }

    fn features(&self, now: u64, streamed: [Option<Point>; 3]) -> Option<Features> {
        let mut x = [f64::NAN; FEATURES.len()];
        let recent = now - 30;
        let reference = quote(&self.pools[0], recent, false).filter(|bar| now - bar.end <= 120)?;
        let mut values = [f64::NAN; 3];
        let mut newest = 0;
        let mut spot = f64::NAN;
        let mut low = f64::INFINITY;
        let mut high: f64 = 0.0;
        for (i, pool) in self.pools.iter().enumerate() {
            let mut latest = quote(pool, now, true).map(|bar| (bar.end, bar.close));
            // An opening can arrive before the final 15s REST bar is published.
            // Only completed pre-opening trades may fill that gap.
            if let Some(tick) =
                streamed[i].filter(|p| p.time < now * 1000 && now * 1000 - p.time <= 120_000)
            {
                let end = (tick.time / CANDLE_MS + 1) * 15;
                if latest.is_none_or(|(time, _)| end > time) {
                    latest = Some((end, tick.price));
                }
            }
            if let Some((time, price)) = latest {
                values[i] = price;
                low = low.min(price);
                high = high.max(price);
                if time > newest {
                    newest = time;
                    spot = price;
                }
            }
        }
        if !spot.is_finite() {
            return None;
        }
        x[0] = 10_000.0 * (spot / reference.close).ln();
        x[1] = values.iter().filter(|v| v.is_finite()).count() as f64;
        let bitcoin = self.hourly(now - 3600);
        for (i, hours) in [1, 4, 24].into_iter().enumerate() {
            x[2 + i] = 10_000.0 * (bitcoin / self.hourly(now - (hours + 1) * 3600)).ln();
        }
        for (i, seconds) in [30, 60, 300, 900].into_iter().enumerate() {
            let moves = std::array::from_fn(|p| {
                quote(&self.pools[p], now - seconds, true)
                    .map_or(f64::NAN, |bar| 10_000.0 * (values[p] / bar.close).ln())
            });
            x[5 + 2 * i] = median(moves);
            x[6 + 2 * i] = moves
                .into_iter()
                .filter(|v| v.is_finite() && *v != 0.0)
                .map(f64::signum)
                .sum();
        }
        x[13] = 10_000.0 * (high / low).ln();
        x[14] = median(
            self.pools
                .each_ref()
                .map(|pool| volatility(pool, recent).unwrap_or(f64::NAN)),
        );
        if let Some(swaps) = &self.flow {
            let cutoff = now - 5;
            for (i, seconds) in [15, 60, 300].into_iter().enumerate() {
                let (mut buy, mut sell) = (0.0, 0.0);
                for &(time, buys, sells) in swaps {
                    if time >= cutoff - seconds && time < cutoff {
                        buy += buys;
                        sell += sells;
                    }
                }
                let size = buy + sell;
                x[15 + 2 * i] = size;
                x[16 + 2 * i] = if size > 0.0 { (buy - sell) / size } else { 0.0 };
            }
        }
        for (i, pool) in self.pools[1..].iter().enumerate() {
            if !pool.is_empty() {
                x[21 + i] = pool
                    .iter()
                    .filter(|b| b.end > recent - 300 && b.end <= recent)
                    .map(|b| b.volume)
                    .sum();
            }
        }
        Some(x)
    }

    pub(super) fn path(
        &self,
        opening: u64,
        streamed: [Option<Point>; 3],
    ) -> Option<[f64; SECONDS]> {
        let x = self.features(opening / 1000, streamed)?;
        Some(MODEL.project(&x))
    }
}
