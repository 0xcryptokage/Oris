use std::{
    collections::{HashMap, HashSet},
    fs,
    future::Future,
    io,
    path::Path,
    time::Duration,
};

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

use crate::{
    CoinGecko, MarketState,
    coingecko::{Error, ReserveSide},
    now,
};

const MIN_VOLUME24H_USD: u64 = 1_000;
const MIN_SIDE_USD: u64 = 1_000;
const MIN_SIDE_PERCENT: u64 = 1;
const LARGE_POOL_PRICE_CHECK_USD: u64 = 1_000_000;
const MIN_MARKET_PRICED_PERCENT: u64 = 25;
const PRICE_MATCH_MARGIN: Decimal = Decimal::from_parts(25, 0, 0, false, 2);
const POOLS_PER_PAGE: usize = 20;
const MAX_PAGES: usize = 450;
const RESERVE_BATCH_SIZE: usize = 50;
const PRICE_BATCH_SIZE: usize = 100;
const REQUEST_INTERVAL: Duration = Duration::from_millis(200);
const FIRST_REFRESH_INTERVAL: Duration = Duration::from_secs(5 * 60);
const REFRESH_INTERVAL: Duration = Duration::from_secs(2 * 60 * 60);
const MAX_POINTS: usize = 85;
const HISTORY_FILE: &str = "data/active-liquidity-v2.json";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveLiquidity {
    min_volume24h_usd: u64,
    min_side_usd: u64,
    min_side_percent: u64,
    large_pool_price_check_usd: u64,
    min_market_priced_percent: u64,
    refresh_interval_seconds: u64,
    refreshing: bool,
    history: Vec<LiquiditySnapshot>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LiquiditySnapshot {
    fetched_at: u64,
    liquidity_usd: Decimal,
    qualifying_pool_count: usize,
    screened_pool_count: usize,
    missing_pool_count: usize,
    scan_limited: bool,
}

impl ActiveLiquidity {
    pub(crate) fn restore() -> Self {
        let mut history: Vec<LiquiditySnapshot> = match fs::read(HISTORY_FILE) {
            Ok(contents) => serde_json::from_slice(&contents).unwrap_or_else(|error| {
                tracing::warn!(%error, "could not read active liquidity history");
                Vec::new()
            }),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(error) => {
                tracing::warn!(%error, "could not load active liquidity history");
                Vec::new()
            }
        };
        history.retain(|point| {
            point.fetched_at > 0
                && point.fetched_at <= now()
                && point.liquidity_usd >= Decimal::ZERO
                && point.qualifying_pool_count <= point.screened_pool_count
        });
        history.sort_by_key(|point| point.fetched_at);
        history.dedup_by_key(|point| point.fetched_at);
        trim_history(&mut history);
        Self {
            min_volume24h_usd: MIN_VOLUME24H_USD,
            min_side_usd: MIN_SIDE_USD,
            min_side_percent: MIN_SIDE_PERCENT,
            large_pool_price_check_usd: LARGE_POOL_PRICE_CHECK_USD,
            min_market_priced_percent: MIN_MARKET_PRICED_PERCENT,
            refresh_interval_seconds: REFRESH_INTERVAL.as_secs(),
            refreshing: history.is_empty(),
            history,
        }
    }
}

pub(crate) async fn refresh(client: CoinGecko, state: MarketState) {
    let last_snapshot = state
        .read()
        .await
        .active_liquidity
        .as_ref()
        .and_then(|active| {
            active
                .history
                .last()
                .map(|point| (point.fetched_at, snapshot_interval(active.history.len())))
        });
    if let Some((last_fetch, interval)) = last_snapshot {
        let age = Duration::from_secs(now().saturating_sub(last_fetch));
        tokio::time::sleep(interval.saturating_sub(age)).await;
    }

    loop {
        if let Some(active) = &mut state.write().await.active_liquidity {
            active.refreshing = true;
        }

        let delay = match scan(&client).await {
            Ok(point) => {
                tracing::info!(
                    qualifying_pools = point.qualifying_pool_count,
                    screened_pools = point.screened_pool_count,
                    missing_pools = point.missing_pool_count,
                    scan_limited = point.scan_limited,
                    "updated Active Solana DEX liquidity"
                );
                let history = {
                    let mut snapshot = state.write().await;
                    let Some(active) = &mut snapshot.active_liquidity else {
                        return;
                    };
                    active.refreshing = false;
                    if active
                        .history
                        .last()
                        .is_some_and(|previous| previous.fetched_at == point.fetched_at)
                    {
                        active.history.pop();
                    }
                    active.history.push(point);
                    trim_history(&mut active.history);
                    active.history.clone()
                };
                let interval = snapshot_interval(history.len());
                match tokio::task::spawn_blocking(move || save_history(&history)).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => {
                        tracing::warn!(%error, "could not save active liquidity history")
                    }
                    Err(error) => tracing::warn!(%error, "active liquidity history task failed"),
                }
                interval
            }
            Err(error) => {
                tracing::warn!(%error, "could not refresh Active Solana DEX liquidity");
                if let Some(active) = &mut state.write().await.active_liquidity {
                    active.refreshing = false;
                }
                REFRESH_INTERVAL.max(error.retry_after().unwrap_or_default())
            }
        };
        tokio::time::sleep(delay).await;
    }
}

fn snapshot_interval(point_count: usize) -> Duration {
    if point_count < 2 {
        FIRST_REFRESH_INTERVAL
    } else {
        REFRESH_INTERVAL
    }
}

async fn scan(client: &CoinGecko) -> Result<LiquiditySnapshot, Error> {
    let mut pace = tokio::time::interval(REQUEST_INTERVAL);
    pace.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    let mut scan_limited = false;
    for page in 1..=MAX_PAGES {
        let result = request(&mut pace, || {
            client.active_pool_page(page, MIN_VOLUME24H_USD, 2 * MIN_SIDE_USD)
        })
        .await?;
        let previous_len = candidates.len();
        candidates.extend(
            result
                .addresses
                .into_iter()
                .filter(|address| seen.insert(address.clone())),
        );
        scan_limited |= candidates.len() - previous_len != result.row_count;
        if result.row_count < POOLS_PER_PAGE {
            break;
        }
        if candidates.len() == previous_len || page == MAX_PAGES {
            scan_limited = true;
            break;
        }
    }
    if candidates.is_empty() {
        return Err(Error::Empty);
    }
    tracing::info!(
        candidate_pools = candidates.len(),
        "checking both reserves for Solana DEX pools"
    );

    let mut result = LiquiditySnapshot {
        fetched_at: 0,
        liquidity_usd: Decimal::ZERO,
        qualifying_pool_count: 0,
        screened_pool_count: candidates.len(),
        missing_pool_count: 0,
        scan_limited,
    };
    let mut eligible = Vec::new();
    for batch in candidates.chunks(RESERVE_BATCH_SIZE) {
        let reserves = request(&mut pace, || client.pool_reserves(batch)).await?;
        let mut measured = HashSet::new();
        for pool in reserves {
            let (Some(base), Some(quote), Some(volume24h)) =
                (pool.base.usd, pool.quote.usd, pool.volume24h_usd)
            else {
                continue;
            };
            if measured.insert(pool.address.clone())
                && let Some(reserve) = qualifying_reserve(base, quote, volume24h)
            {
                eligible.push((pool, reserve));
            }
        }
        result.missing_pool_count += batch.len() - measured.len();
    }
    if result.missing_pool_count == result.screened_pool_count {
        return Err(Error::Empty);
    }

    let cutoff = Decimal::from(LARGE_POOL_PRICE_CHECK_USD);
    let tracked_mints: HashSet<_> = eligible
        .iter()
        .filter(|(_, reserve)| *reserve >= cutoff)
        .flat_map(|(pool, _)| [&pool.base.mint, &pool.quote.mint])
        .flatten()
        .cloned()
        .collect();
    let tracked_mints: Vec<_> = tracked_mints.into_iter().collect();
    let mut market_prices = HashMap::new();
    for batch in tracked_mints.chunks(PRICE_BATCH_SIZE) {
        market_prices.extend(request(&mut pace, || client.solana_market_prices(batch)).await?);
    }
    for (pool, reserve) in eligible {
        if reserve >= cutoff
            && !valid_market_value([&pool.base, &pool.quote], reserve, &market_prices)
        {
            continue;
        }
        result.liquidity_usd = result
            .liquidity_usd
            .checked_add(reserve)
            .ok_or(Error::Payload)?;
        result.qualifying_pool_count += 1;
    }
    result.fetched_at = now();
    Ok(result)
}

async fn request<T, F>(pace: &mut tokio::time::Interval, fetch: impl Fn() -> F) -> Result<T, Error>
where
    F: Future<Output = Result<T, Error>>,
{
    pace.tick().await;
    match fetch().await {
        Err(error) if error.is_transient() => {
            tokio::time::sleep(error.retry_after().unwrap_or(Duration::from_secs(2))).await;
            pace.tick().await;
            fetch().await
        }
        result => result,
    }
}

fn qualifying_reserve(base: Decimal, quote: Decimal, volume24h: Decimal) -> Option<Decimal> {
    let smaller_side = base.min(quote);
    let total = base + quote;
    (volume24h >= Decimal::from(MIN_VOLUME24H_USD)
        && smaller_side >= Decimal::from(MIN_SIDE_USD)
        && smaller_side * Decimal::ONE_HUNDRED >= total * Decimal::from(MIN_SIDE_PERCENT))
    .then_some(total)
}

fn valid_market_value(
    sides: [&ReserveSide; 2],
    total: Decimal,
    market_prices: &HashMap<String, Decimal>,
) -> bool {
    let mut corroborated = Decimal::ZERO;
    for side in sides {
        let Some(price) = side.mint.as_ref().and_then(|mint| market_prices.get(mint)) else {
            continue;
        };
        let (Some(balance), Some(reported)) = (side.balance, side.usd) else {
            return false;
        };
        let Some(valued) = balance.checked_mul(*price) else {
            return false;
        };
        if (valued - reported).abs() > reported * PRICE_MATCH_MARGIN {
            return false;
        }
        corroborated += reported;
    }
    corroborated * Decimal::ONE_HUNDRED >= total * Decimal::from(MIN_MARKET_PRICED_PERCENT)
}

fn trim_history(history: &mut Vec<LiquiditySnapshot>) {
    let excess = history.len().saturating_sub(MAX_POINTS);
    history.drain(..excess);
}

fn save_history(history: &[LiquiditySnapshot]) -> io::Result<()> {
    let path = Path::new(HISTORY_FILE);
    fs::create_dir_all("data")?;
    let temp = path.with_extension("tmp");
    fs::write(&temp, serde_json::to_vec(history)?)?;
    fs::rename(temp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_both_reserves_of_active_pools_with_two_sided_liquidity() {
        assert_eq!(
            qualifying_reserve(1_000.into(), 99_000.into(), 1_000.into()),
            Some(100_000.into())
        );
        assert_eq!(
            qualifying_reserve(1_000.into(), 99_000.into(), 999.into()),
            None
        );
        assert_eq!(
            qualifying_reserve(999.into(), 2_000.into(), 2_000.into()),
            None
        );
        assert_eq!(
            qualifying_reserve(1_000.into(), 100_000.into(), 2_000.into()),
            None
        );
        assert_eq!(
            qualifying_reserve(9_449_966_545_u64.into(), Decimal::new(10, 2), 0.into()),
            None
        );
    }

    #[test]
    fn large_pool_valuation_requires_prices_that_corroborate_material_reserves() {
        let sol = ReserveSide {
            mint: Some("sol".to_owned()),
            balance: Some(10_000.into()),
            usd: Some(600_000.into()),
        };
        let unpriced = ReserveSide {
            mint: Some("unpriced".to_owned()),
            balance: Some(400_000.into()),
            usd: Some(400_000.into()),
        };
        let total = 1_000_000.into();
        let at_market = HashMap::from([("sol".to_owned(), 60.into())]);
        assert!(valid_market_value([&sol, &unpriced], total, &at_market));
        assert!(!valid_market_value(
            [&sol, &unpriced],
            total,
            &HashMap::new()
        ));
        let mismatched = HashMap::from([("sol".to_owned(), 40.into())]);
        assert!(!valid_market_value([&sol, &unpriced], total, &mismatched));
        assert!(!valid_market_value(
            [&sol, &unpriced],
            3_000_000.into(),
            &at_market
        ));
    }
}
