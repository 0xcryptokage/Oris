mod active_liquidity;
mod coingecko;
mod earnings;
mod fee_apr;
mod forecast;
mod pool_links;
mod pool_search;
mod protocol_fees;
mod traders;

use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{Json, Router, extract::State, http::header, routing::get};
use rust_decimal::Decimal;
use serde::Serialize;
use tokio::sync::RwLock;

pub use coingecko::CoinGecko;

const REFRESH_INTERVAL: Duration = Duration::from_secs(300);
const MAX_BACKOFF: Duration = Duration::from_secs(3600);
const MAX_HISTORY: usize = 289;
const WATCHLIST: &str = include_str!("tracked-pools.txt");

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    CoinGecko,
    GeckoTerminal,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Token {
    mint: String,
    symbol: Option<String>,
    image_url: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pool {
    address: String,
    dex: String,
    #[serde(skip)]
    dex_id: String,
    liquidity_url: Option<String>,
    base: Token,
    quote: Token,
    liquidity_usd: Option<Decimal>,
    volume24h_usd: Option<Decimal>,
    swap_fee_percent: Option<Decimal>,
    lp_fee_rate_percent: Option<Decimal>,
    fee_apr_percent: Option<Decimal>,
    fee_apr_basis: Option<fee_apr::Basis>,
    #[serde(skip)]
    lp_fees: Option<fee_apr::LpFees>,
    buys24h: Option<u64>,
    sells24h: Option<u64>,
    unique_traders24h: Option<u64>,
}

impl Pool {
    fn has_mints(&self, first: &str, second: &str) -> bool {
        (self.base.mint == first && self.quote.mint == second)
            || (self.base.mint == second && self.quote.mint == first)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VenueVolume {
    venue: String,
    volume_usd: Decimal,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LiquidityPoint {
    fetched_at: u64,
    liquidity_usd: Decimal,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PoolSnapshot {
    fetched_at: u64,
    pools: Vec<Pool>,
    liquidity_usd: Option<Decimal>,
    volume24h_usd: Option<Decimal>,
    venue_volumes: Vec<VenueVolume>,
    liquidity_history: Vec<LiquidityPoint>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SolQuote {
    usd: Decimal,
    observed_at: Option<u64>,
    fetched_at: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketSnapshot {
    source: Source,
    tracked_pools: usize,
    markets: Option<PoolSnapshot>,
    sol: Option<SolQuote>,
    active_liquidity: Option<active_liquidity::ActiveLiquidity>,
}

type MarketState = Arc<RwLock<MarketSnapshot>>;

pub fn router(client: CoinGecko) -> Router {
    let active_liquidity = matches!(client.source(), Source::CoinGecko)
        .then(active_liquidity::ActiveLiquidity::restore);
    let state = Arc::new(RwLock::new(MarketSnapshot {
        source: client.source(),
        tracked_pools: WATCHLIST.lines().count(),
        markets: None,
        sol: None,
        active_liquidity,
    }));
    if matches!(client.source(), Source::CoinGecko) {
        tokio::spawn(active_liquidity::refresh(
            client.clone(),
            Arc::clone(&state),
        ));
    }
    let protocol_client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(6))
        .build()
        .inspect_err(|error| tracing::warn!(%error, "could not create protocol fee client"))
        .ok();
    let estimates = earnings::routes(client.clone(), protocol_client.clone(), Arc::clone(&state));
    let search = pool_search::routes(client.clone(), protocol_client.clone());
    let traders = traders::routes(client.clone());
    let forecast = forecast::routes(client.clone());
    tokio::spawn(refresh(client, protocol_client, Arc::clone(&state)));
    Router::new()
        .route("/explore", get(explore))
        .with_state(state)
        .merge(estimates)
        .merge(search)
        .merge(traders)
        .merge(forecast)
}

async fn explore(State(state): State<MarketState>) -> impl axum::response::IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(state.read().await.clone()),
    )
}

async fn refresh(client: CoinGecko, protocol_client: Option<reqwest::Client>, state: MarketState) {
    let mut backoff = REFRESH_INTERVAL;
    let addresses: Vec<_> = WATCHLIST.lines().collect();
    loop {
        let (mut pools, quote) = tokio::join!(client.pools(&addresses), client.sol_quote());
        if let (Ok(pools), Some(protocol_client)) = (&mut pools, &protocol_client)
            && matches!(client.source(), Source::CoinGecko)
        {
            protocol_fees::enrich(protocol_client, pools).await;
        }
        let mut retry_after = None;
        let mut failed = false;
        let mut snapshot = state.write().await;
        match pools {
            Ok(pools) => {
                let fetched_at = now();
                let history = snapshot
                    .markets
                    .take()
                    .map(|market| market.liquidity_history)
                    .unwrap_or_default();
                snapshot.markets = Some(PoolSnapshot::from_pools(
                    fetched_at,
                    pools,
                    addresses.len(),
                    history,
                ));
            }
            Err(error) => {
                failed = true;
                retry_after = error.retry_after();
                tracing::warn!(%error, "could not refresh Solana pools");
            }
        }
        match quote {
            Ok(quote) => snapshot.sol = Some(quote),
            Err(error) => {
                failed = true;
                retry_after = retry_after.max(error.retry_after());
                tracing::warn!(%error, "could not refresh SOL quote");
            }
        }
        drop(snapshot);

        if matches!(client.source(), Source::GeckoTerminal) {
            // The public endpoints are for previews. Only a keyed connection runs scheduled refreshes.
            return;
        }
        let delay = if failed {
            let delay = backoff.max(retry_after.unwrap_or_default());
            backoff = (backoff * 2).min(MAX_BACKOFF);
            delay
        } else {
            backoff = REFRESH_INTERVAL;
            REFRESH_INTERVAL
        };
        tokio::time::sleep(delay).await;
    }
}

impl PoolSnapshot {
    fn from_pools(
        fetched_at: u64,
        pools: Vec<Pool>,
        expected_count: usize,
        mut liquidity_history: Vec<LiquidityPoint>,
    ) -> Self {
        let mut venue_volumes = Vec::new();
        let liquidity_usd = (pools.len() == expected_count)
            .then(|| total(&pools, |pool| pool.liquidity_usd))
            .flatten();
        let volume24h_usd = (pools.len() == expected_count)
            .then(|| total(&pools, |pool| pool.volume24h_usd))
            .flatten();
        if volume24h_usd.is_some() {
            let mut by_venue = BTreeMap::<_, Decimal>::new();
            for pool in &pools {
                if let Some(volume) = pool.volume24h_usd {
                    *by_venue.entry(pool.dex.clone()).or_default() += volume;
                }
            }
            let mut volumes: Vec<_> = by_venue.into_iter().collect();
            volumes.sort_by(|a, b| b.1.cmp(&a.1));
            let others = volumes.split_off(volumes.len().min(3));
            venue_volumes.extend(
                volumes
                    .into_iter()
                    .map(|(venue, volume_usd)| VenueVolume { venue, volume_usd }),
            );
            if !others.is_empty() {
                venue_volumes.push(VenueVolume {
                    venue: "Others".to_owned(),
                    volume_usd: others.into_iter().map(|(_, volume)| volume).sum(),
                });
            }
        }
        if let Some(liquidity_usd) = liquidity_usd {
            liquidity_history.push(LiquidityPoint {
                fetched_at,
                liquidity_usd,
            });
            let excess = liquidity_history.len().saturating_sub(MAX_HISTORY);
            liquidity_history.drain(..excess);
        }

        Self {
            fetched_at,
            pools,
            liquidity_usd,
            volume24h_usd,
            venue_volumes,
            liquidity_history,
        }
    }
}

fn total(pools: &[Pool], field: impl Fn(&Pool) -> Option<Decimal>) -> Option<Decimal> {
    if pools.is_empty() {
        return None;
    }
    pools
        .iter()
        .try_fold(Decimal::ZERO, |sum, pool| sum.checked_add(field(pool)?))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pool(dex: &str, liquidity: i64, volume: i64) -> Pool {
        let token = Token {
            mint: "mint".into(),
            symbol: Some("TOK".into()),
            image_url: None,
        };
        Pool {
            address: "address".into(),
            dex: dex.into(),
            dex_id: dex.into(),
            liquidity_url: None,
            base: token.clone(),
            quote: token,
            liquidity_usd: Some(liquidity.into()),
            volume24h_usd: Some(volume.into()),
            swap_fee_percent: None,
            lp_fee_rate_percent: None,
            fee_apr_percent: None,
            fee_apr_basis: None,
            lp_fees: None,
            buys24h: None,
            sells24h: None,
            unique_traders24h: None,
        }
    }

    #[test]
    fn totals_cover_only_complete_snapshots_and_group_other_venues() {
        let pools = vec![
            pool("Orca", 20, 7),
            pool("Meteora", 15, 4),
            pool("Raydium", 13, 6),
            pool("PumpSwap", 2, 3),
            pool("Other DEX", 1, 1),
        ];
        let complete = PoolSnapshot::from_pools(100, pools.clone(), 5, vec![]);
        assert_eq!(complete.liquidity_usd, Some(51.into()));
        assert_eq!(complete.volume24h_usd, Some(21.into()));
        assert_eq!(complete.venue_volumes[3].venue, "Others");
        assert_eq!(complete.venue_volumes[3].volume_usd, 4.into());
        let partial = PoolSnapshot::from_pools(200, pools, 6, complete.liquidity_history);
        assert!(partial.liquidity_usd.is_none());
        assert!(partial.volume24h_usd.is_none());
        assert_eq!(partial.liquidity_history.len(), 1);
    }
}
