//! One shared CoinGecko input frame per UTC opening, independent of viewer count.
use std::{
    collections::{BTreeMap, HashSet},
    time::Duration,
};

use serde::Deserialize;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::time::timeout;

use super::{
    BTC_POOLS, ORCA_BTC_POOL,
    direction::{Bar, Frame},
    pool_bars,
};
use crate::CoinGecko;

const CBBTC: &str = "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij";
const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

#[derive(Default)]
pub(super) struct Hourly {
    as_of: u64,
    prices: Vec<(u64, f64)>,
}

#[derive(Deserialize)]
struct Chart {
    prices: Vec<(u64, f64)>,
}

impl Hourly {
    async fn read(
        &mut self,
        client: &CoinGecko,
        opening: u64,
        budget: Duration,
    ) -> Vec<(u64, f64)> {
        let hour = opening / 3600 * 3600;
        if self.as_of != hour {
            let params = [
                ("vs_currency", "usd"),
                ("interval", "hourly"),
                ("from", &(hour - 28 * 3600).to_string()),
                ("to", &hour.to_string()),
            ];
            let request = client.pro::<Chart>("/coins/bitcoin/market_chart/range", &params);
            if let Ok(Ok(chart)) = timeout(budget.min(Duration::from_secs(4)), request).await {
                let mut prices: Vec<_> = chart
                    .prices
                    .into_iter()
                    .filter(|(ms, price)| *ms <= hour * 1000 && *price > 0.0)
                    .map(|(ms, price)| (ms / 1000, price))
                    .collect();
                prices.sort_by_key(|p| p.0);
                if !prices.is_empty() {
                    self.prices = prices;
                    self.as_of = hour;
                }
            }
        }
        self.prices.clone()
    }
}

#[derive(Deserialize)]
struct Page {
    data: Vec<Trade>,
    meta: Cursor,
}

#[derive(Deserialize)]
struct Cursor {
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct Trade {
    id: String,
    attributes: Swap,
}

#[derive(Deserialize)]
struct Swap {
    block_timestamp: String,
    from_token_address: String,
    to_token_address: String,
    from_token_amount: String,
    to_token_amount: String,
    #[serde(default)]
    is_anomalous: Option<bool>,
}

type Flow = Vec<(u64, f64, f64)>;

async fn flow(client: &CoinGecko, opening: u64) -> Option<Flow> {
    let path = format!("/networks/solana/pools/{ORCA_BTC_POOL}/trades/range");
    let from = (opening - 305).to_string();
    let to = (opening - 5).to_string();
    let mut cursor: Option<String> = None;
    let mut ids = HashSet::new();
    let mut swaps = Vec::new();
    // Do not pass partial buy/sell totals into the model on a busy round.
    for _ in 0..8 {
        let mut params = vec![
            ("from", from.as_str()),
            ("to", to.as_str()),
            ("per_page", "300"),
            ("token", CBBTC),
            ("include_anomalous", "false"),
        ];
        if let Some(value) = cursor.as_deref() {
            params.push(("cursor", value));
        }
        let page: Page = client.pro_onchain(&path, &params).await.ok()?;
        for trade in page.data {
            let s = trade.attributes;
            if s.is_anomalous == Some(true) || !ids.insert(trade.id) {
                continue;
            }
            let time = OffsetDateTime::parse(&s.block_timestamp, &Rfc3339)
                .ok()?
                .unix_timestamp() as u64;
            if !(opening - 305..opening - 5).contains(&time) {
                continue;
            }
            let (buy, amount) = match (s.from_token_address.as_str(), s.to_token_address.as_str()) {
                (USDC, CBBTC) => (true, s.to_token_amount),
                (CBBTC, USDC) => (false, s.from_token_amount),
                _ => return None,
            };
            let quantity = amount
                .parse::<f64>()
                .ok()
                .filter(|x| x.is_finite() && *x > 0.0)?;
            swaps.push(if buy {
                (time, quantity, 0.0)
            } else {
                (time, 0.0, quantity)
            });
        }
        if page.meta.next_cursor.is_none() {
            return Some(swaps);
        }
        if cursor == page.meta.next_cursor {
            return None;
        }
        cursor = page.meta.next_cursor;
    }
    None
}

async fn bars(client: &CoinGecko, pool: &str, opening: u64, budget: Duration) -> Vec<Bar> {
    timeout(
        budget.min(Duration::from_secs(5)),
        pool_bars(client, pool, "84", opening),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default()
}

pub(super) async fn orca_bars(client: &CoinGecko, start_ms: u64, budget: Duration) -> Vec<Bar> {
    bars(client, ORCA_BTC_POOL, start_ms / 1000, budget).await
}

pub(super) fn merge_orca(frame: &mut Frame, earlier: Vec<Bar>, fresh: Vec<Bar>) {
    if earlier.is_empty() && fresh.is_empty() {
        return;
    }
    let bars = earlier
        .into_iter()
        .chain(std::mem::take(&mut frame.pools[0]))
        .chain(fresh)
        .map(|bar| (bar.end, bar))
        .collect::<BTreeMap<_, _>>();
    frame.pools[0] = bars.into_values().collect();
}

pub(super) async fn load(
    client: &CoinGecko,
    hourly: &mut Hourly,
    start_ms: u64,
    budget: Duration,
) -> Frame {
    let time = start_ms / 1000;
    let (orca, meteora, zerofi, bitcoin, trades) = tokio::join!(
        bars(client, BTC_POOLS[0], time, budget),
        bars(client, BTC_POOLS[1], time, budget),
        bars(client, BTC_POOLS[2], time, budget),
        hourly.read(client, time, budget),
        timeout(budget.min(Duration::from_secs(6)), flow(client, time)),
    );
    let frame = Frame {
        pools: [orca, meteora, zerofi],
        bitcoin,
        flow: trades.ok().flatten(),
    };
    if frame.flow.is_none() || frame.bitcoin.is_empty() || frame.pools.iter().any(Vec::is_empty) {
        tracing::warn!(flow = frame.flow.is_some(), hourly = frame.bitcoin.len(),
            bars = ?frame.pools.each_ref().map(Vec::len), "Incomplete CoinGecko forecast inputs");
    }
    frame
}
