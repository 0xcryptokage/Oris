mod replay;

use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::Path,
    sync::Arc,
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path as RoutePath, Query, State},
    http::{StatusCode, header},
    routing::get,
};
use futures_util::{StreamExt, stream};
use moka::future::Cache;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use tokio::{
    sync::{Mutex, RwLock, Semaphore},
    task::JoinSet,
    time::{Interval, MissedTickBehavior, interval, sleep},
};

use crate::{
    CoinGecko, Source, WATCHLIST,
    coingecko::{Error, is_solana_address},
    now,
};

use self::replay::{DAY_SECONDS, PERIODS, Replay, WalletHistory, WalletTrade, WindowStats};

const BOARD_AGE: Duration = Duration::from_secs(60 * 60);
const FIRST_RETRY: Duration = Duration::from_secs(5 * 60);
const MAX_BOARD_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const BOARD_FILE: &str = "data/trader-leaderboard.json";
const DISCOVERY_VERSION: u32 = 2;
const CANDIDATES_PER_POOL: usize = 30;
const MAX_SAMPLED_SWAPS_PER_WALLET: usize = 12;
const POOL_CONCURRENCY: usize = 4;
const WALLET_CONCURRENCY: usize = 8;
const WALLET_REQUEST_INTERVAL: Duration = Duration::from_millis(300);
const WALLET_REQUEST_LIMIT: usize = 240;
const FIRST_SCAN_WALLET_LIMIT: usize = 480;
const EXTRA_WALLET_REQUEST_LIMIT: usize = 120;
const MAX_TRADE_PAGES: usize = 5;
const BOARD_SIZE: usize = 20;

#[derive(Clone)]
struct TradersState {
    client: CoinGecko,
    board: Arc<RwLock<Option<BoardSnapshot>>>,
    previous: Cache<u64, HashMap<String, [Replay; 3]>>,
}

pub(crate) fn routes(client: CoinGecko) -> Router {
    let pro = matches!(client.source(), Source::CoinGecko);
    let state = TradersState {
        client,
        board: Arc::new(RwLock::new(pro.then(restore_board).flatten())),
        previous: Cache::builder()
            .max_capacity(8)
            .time_to_live(BOARD_AGE)
            .build(),
    };
    if pro {
        tokio::spawn(refresh_board(state.clone()));
    }
    Router::new()
        .route("/traders", get(leaderboard))
        .route("/traders/{address}/estimate", get(estimate))
        .with_state(state)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Leaderboard {
    as_of: u64,
    pools_sampled: usize,
    windows: [RankedWindow; 3],
}

#[derive(Clone, Deserialize, Serialize)]
struct RankedWindow {
    days: u64,
    traders: Vec<Trader>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Trader {
    address: String,
    #[serde(flatten)]
    stats: WindowStats,
}

#[derive(Deserialize, Serialize)]
struct BoardSnapshot {
    fetched_at: u64,
    board: Leaderboard,
    replays: HashMap<String, [Replay; 3]>,
    #[serde(default)]
    ranking_limit: usize,
    #[serde(default)]
    discovery_version: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BoardResponse {
    #[serde(flatten)]
    board: Leaderboard,
    refresh_after: u64,
}

impl BoardSnapshot {
    fn age(&self, time: u64) -> Duration {
        Duration::from_secs(time.saturating_sub(self.fetched_at))
    }

    fn refresh_after(&self) -> u64 {
        if self.ranking_limit != BOARD_SIZE || self.discovery_version != DISCOVERY_VERSION {
            return self.fetched_at;
        }
        self.fetched_at.saturating_add(BOARD_AGE.as_secs())
    }
}

async fn leaderboard(State(state): State<TradersState>) -> impl axum::response::IntoResponse {
    let board = state.board.read().await;
    let time = now();
    let status = [(header::CACHE_CONTROL, "no-store")];
    let snapshot = board
        .as_ref()
        .filter(|snapshot| snapshot.age(time) < MAX_BOARD_AGE);
    let code = if snapshot.is_some() {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        status,
        Json(snapshot.map(|snapshot| BoardResponse {
            board: snapshot.board.clone(),
            refresh_after: snapshot.refresh_after(),
        })),
    )
}

async fn refresh_board(state: TradersState) {
    let mut retry = FIRST_RETRY;
    loop {
        let (next, previous, wallet_limit) = state.board.read().await.as_ref().map_or_else(
            || (0, Vec::new(), FIRST_SCAN_WALLET_LIMIT),
            |snapshot| {
                let limit = if snapshot.discovery_version == DISCOVERY_VERSION {
                    WALLET_REQUEST_LIMIT
                } else {
                    FIRST_SCAN_WALLET_LIMIT
                };
                (
                    snapshot.refresh_after(),
                    ranked_wallets(&snapshot.board),
                    limit,
                )
            },
        );
        sleep(Duration::from_secs(next.saturating_sub(now()))).await;
        match refresh(&state.client, previous, wallet_limit).await {
            Ok(snapshot) => {
                retry = FIRST_RETRY;
                if let Err(error) = save_board(&snapshot) {
                    tracing::warn!(%error, "could not save Solana trader leaderboard");
                }
                let old = state
                    .board
                    .read()
                    .await
                    .as_ref()
                    .map(|old| (old.board.as_of, old.replays.clone()));
                if let Some((as_of, replays)) = old {
                    state.previous.insert(as_of, replays).await;
                }
                *state.board.write().await = Some(snapshot);
            }
            Err(error) => {
                tracing::warn!(%error, "could not refresh Solana trader leaderboard");
                sleep(retry.max(error.retry_after().unwrap_or_default())).await;
                retry = (retry * 2).min(BOARD_AGE);
            }
        }
    }
}

fn restore_board() -> Option<BoardSnapshot> {
    let contents = match fs::read(BOARD_FILE) {
        Ok(contents) => contents,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return None,
        Err(error) => {
            tracing::warn!(%error, "could not load Solana trader leaderboard");
            return None;
        }
    };
    read_cached_board(&contents, now())
}

fn read_cached_board(contents: &[u8], time: u64) -> Option<BoardSnapshot> {
    let mut snapshot: BoardSnapshot = serde_json::from_slice(contents)
        .inspect_err(|error| tracing::warn!(%error, "could not read Solana trader leaderboard"))
        .ok()?;
    if snapshot.board.as_of > snapshot.fetched_at
        || snapshot.fetched_at > time
        || snapshot.age(time) >= MAX_BOARD_AGE
    {
        return None;
    }
    for window in &mut snapshot.board.windows {
        window
            .traders
            .retain(|trader| eligible_for_ranking(trader.stats));
    }
    Some(snapshot)
}

fn save_board(snapshot: &BoardSnapshot) -> io::Result<()> {
    let path = Path::new(BOARD_FILE);
    fs::create_dir_all("data")?;
    let temp = path.with_extension("tmp");
    fs::write(&temp, serde_json::to_vec(snapshot)?)?;
    fs::rename(temp, path)
}

async fn copy_replay(
    state: &TradersState,
    address: &str,
    as_of: u64,
    period: usize,
) -> Option<Replay> {
    if !matches!(state.client.source(), Source::CoinGecko) {
        return None;
    }
    if let Some(snapshot) = state
        .board
        .read()
        .await
        .as_ref()
        .filter(|snapshot| snapshot.board.as_of == as_of && snapshot.age(now()) < MAX_BOARD_AGE)
    {
        return Some(snapshot.replays.get(address)?[period]);
    }
    Some(state.previous.get(&as_of).await?.get(address)?[period])
}

#[derive(Deserialize)]
struct EstimateQuery {
    deposit: String,
    days: u64,
    as_of: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CopyEstimate {
    amount_usd: Decimal,
    as_of: u64,
    matched_sales: u32,
    basis: &'static str,
}

async fn estimate(
    State(state): State<TradersState>,
    RoutePath(address): RoutePath<String>,
    Query(query): Query<EstimateQuery>,
) -> Result<Json<CopyEstimate>, StatusCode> {
    let deposit = Decimal::from_str_exact(&query.deposit)
        .ok()
        .filter(|amount| *amount >= Decimal::new(1, 2) && amount.scale() <= 2)
        .ok_or(StatusCode::BAD_REQUEST)?;
    let period = PERIODS
        .iter()
        .position(|days| *days == query.days)
        .ok_or(StatusCode::BAD_REQUEST)?;
    if !is_solana_address(&address) {
        return Err(StatusCode::NOT_FOUND);
    }
    let replay = copy_replay(&state, &address, query.as_of, period)
        .await
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(Json(CopyEstimate {
        amount_usd: replay
            .pnl
            .checked_mul(deposit)
            .ok_or(StatusCode::BAD_REQUEST)?,
        as_of: query.as_of,
        matched_sales: replay.matched_sales,
        basis: "copyTrade",
    }))
}

#[derive(Deserialize)]
struct PoolTrades {
    data: Vec<PoolTrade>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum PoolTrade {
    Detailed(WalletTrade),
    Discovery(Envelope<PoolTradeAddress>),
}

#[derive(Deserialize)]
struct PoolTradeAddress {
    tx_from_address: Option<String>,
    tx_hash: String,
}

impl PoolTrade {
    fn sender_and_signature(&self) -> Option<(&str, &str)> {
        match self {
            Self::Detailed(trade) => Some((trade.sender(), trade.signature())),
            Self::Discovery(row) => Some((
                row.attributes.tx_from_address.as_deref()?,
                &row.attributes.tx_hash,
            )),
        }
    }
}

#[derive(Deserialize)]
struct Envelope<T> {
    attributes: T,
}

#[derive(Deserialize)]
struct TrendingPools {
    data: Vec<Envelope<PoolAddress>>,
}

#[derive(Deserialize)]
struct PoolAddress {
    address: String,
}

#[derive(Deserialize)]
struct WalletTrades {
    data: Vec<WalletTrade>,
    meta: Cursor,
}

#[derive(Deserialize)]
struct Cursor {
    next_cursor: Option<String>,
}

struct WalletRequests {
    remaining: usize,
    pace: Interval,
}

impl WalletRequests {
    fn new(limit: usize) -> Self {
        let mut pace = interval(WALLET_REQUEST_INTERVAL);
        pace.set_missed_tick_behavior(MissedTickBehavior::Delay);
        Self {
            remaining: limit,
            pace,
        }
    }

    async fn reserve(&mut self) -> bool {
        if self.remaining == 0 {
            return false;
        }
        self.remaining -= 1;
        self.pace.tick().await;
        true
    }
}

fn ranked_wallets(board: &Leaderboard) -> Vec<String> {
    let mut seen = HashSet::new();
    board
        .windows
        .iter()
        .flat_map(|window| &window.traders)
        .filter(|trader| seen.insert(trader.address.as_str()))
        .map(|trader| trader.address.clone())
        .collect()
}

async fn candidate_pools(client: &CoinGecko) -> Vec<String> {
    let mut addresses: Vec<_> = WATCHLIST.lines().map(str::to_owned).collect();
    match client
        .pro_onchain::<TrendingPools>("/networks/solana/trending_pools", &[("duration", "24h")])
        .await
    {
        Ok(trending) => {
            for pool in trending.data {
                let address = pool.attributes.address;
                if is_solana_address(&address) && !addresses.contains(&address) {
                    addresses.push(address);
                }
            }
        }
        Err(error) => tracing::warn!(%error, "could not load trending Solana pools"),
    }
    addresses
}

async fn refresh(
    client: &CoinGecko,
    previous: Vec<String>,
    wallet_limit: usize,
) -> Result<BoardSnapshot, Error> {
    let as_of = now().saturating_sub(120) / 60 * 60;
    let permits = Arc::new(Semaphore::new(POOL_CONCURRENCY));
    let mut reads = JoinSet::new();
    for (index, address) in candidate_pools(client).await.into_iter().enumerate() {
        let client = client.clone();
        let permits = Arc::clone(&permits);
        reads.spawn(async move {
            let _permit = permits.acquire().await.map_err(|_| Error::Request)?;
            let rows: PoolTrades = client
                .pro_onchain(
                    &format!("/networks/solana/pools/{address}/trades"),
                    &[("trading_period", "1d"), ("per_page", "300")],
                )
                .await?;
            Ok::<_, Error>((index, rows.data))
        });
    }
    let mut samples = Vec::new();
    let mut sightings = HashMap::<String, HashSet<String>>::new();
    let mut sampled_trades = HashMap::<String, Vec<WalletTrade>>::new();
    while let Some(result) = reads.join_next().await {
        if let Ok(Ok((index, rows))) = result {
            let mut addresses = Vec::new();
            for row in rows {
                let Some((address, signature)) = row
                    .sender_and_signature()
                    .filter(|(address, _)| is_solana_address(address))
                else {
                    continue;
                };
                let address = address.to_owned();
                sightings
                    .entry(address.clone())
                    .or_default()
                    .insert(signature.to_owned());
                addresses.push(address.clone());
                if let PoolTrade::Detailed(trade) = row {
                    sampled_trades.entry(address).or_default().push(trade);
                }
            }
            samples.push((index, addresses));
        }
    }
    if samples.is_empty() {
        return Err(Error::Empty);
    }
    samples.sort_by_key(|(index, _)| *index);
    let pools_sampled = samples.len();
    let mut seen: HashSet<_> = previous.iter().cloned().collect();
    let mut candidates = previous;
    let mut likely_profitable: Vec<_> = sampled_trades
        .into_iter()
        .filter_map(|(address, trades)| {
            let profit = replay::sampled_profit(trades, &address, as_of)?;
            Some((address, profit))
        })
        .collect();
    likely_profitable.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    candidates.extend(
        likely_profitable
            .into_iter()
            .map(|(address, _)| address)
            .filter(|address| seen.insert(address.clone())),
    );
    let mut pools: Vec<_> = samples
        .into_iter()
        .map(|(_, addresses)| addresses.into_iter())
        .collect();
    for _ in 0..CANDIDATES_PER_POOL {
        for pool in &mut pools {
            if let Some(address) = pool.find(|address| {
                sightings[address].len() <= MAX_SAMPLED_SWAPS_PER_WALLET
                    && seen.insert(address.clone())
            }) {
                candidates.push(address);
            }
        }
    }
    let mut histories = HashMap::new();
    let mut wallet_loaded = candidates.is_empty();
    let mut candidates = candidates.into_iter();
    wallet_loaded |= collect_histories(
        client,
        as_of,
        candidates.by_ref().take(wallet_limit),
        wallet_limit,
        &mut histories,
    )
    .await;
    if PERIODS.iter().enumerate().any(|(index, _)| {
        histories
            .values()
            .filter(|history| eligible_for_ranking(history.stats[index]))
            .take(BOARD_SIZE)
            .count()
            < BOARD_SIZE
    }) {
        wallet_loaded |= collect_histories(
            client,
            as_of,
            candidates.take(EXTRA_WALLET_REQUEST_LIMIT),
            EXTRA_WALLET_REQUEST_LIMIT,
            &mut histories,
        )
        .await;
    }
    if !wallet_loaded {
        return Err(Error::Empty);
    }

    let windows = std::array::from_fn(|index| rank_window(&histories, index));
    let ranked: HashSet<_> = windows
        .iter()
        .flat_map(|window| window.traders.iter().map(|trader| &trader.address))
        .collect();
    let replays = histories
        .into_iter()
        .filter(|(address, _)| ranked.contains(address))
        .map(|(address, history)| (address, history.replays))
        .collect();
    Ok(BoardSnapshot {
        fetched_at: now(),
        board: Leaderboard {
            as_of,
            pools_sampled,
            windows,
        },
        replays,
        ranking_limit: BOARD_SIZE,
        discovery_version: DISCOVERY_VERSION,
    })
}

async fn collect_histories(
    client: &CoinGecko,
    as_of: u64,
    candidates: impl Iterator<Item = String>,
    wallet_limit: usize,
    histories: &mut HashMap<String, WalletHistory>,
) -> bool {
    let mut wallet_loaded = false;
    let requests = &Mutex::new(WalletRequests::new(wallet_limit));
    let mut reads = stream::iter(candidates)
        .map(|address| async move {
            let history = read_history(client, &address, as_of, requests).await;
            (address, history)
        })
        .buffer_unordered(WALLET_CONCURRENCY);
    while let Some((address, result)) = reads.next().await {
        match result {
            Ok(history) => {
                wallet_loaded = true;
                if let Some(history) = history {
                    histories.insert(address, history);
                }
            }
            Err(error) => {
                tracing::warn!(%error, wallet = %address, "could not load wallet ranking inputs");
            }
        }
    }
    wallet_loaded
}

fn eligible_for_ranking(stats: WindowStats) -> bool {
    stats.sold_tokens > 0 && stats.realized_pnl_usd > Decimal::ZERO
}

fn rank_window(histories: &HashMap<String, WalletHistory>, index: usize) -> RankedWindow {
    let mut traders: Vec<_> = histories
        .iter()
        .filter_map(|(address, history)| {
            let stats = history.stats[index];
            eligible_for_ranking(stats).then(|| Trader {
                address: address.clone(),
                stats,
            })
        })
        .collect();
    traders.sort_by(|a, b| {
        (b.stats.winning_tokens * a.stats.sold_tokens)
            .cmp(&(a.stats.winning_tokens * b.stats.sold_tokens))
            .then_with(|| b.stats.realized_pnl_usd.cmp(&a.stats.realized_pnl_usd))
            .then_with(|| a.address.cmp(&b.address))
    });
    traders.truncate(BOARD_SIZE);
    RankedWindow {
        days: PERIODS[index],
        traders,
    }
}

async fn read_history(
    client: &CoinGecko,
    address: &str,
    as_of: u64,
    requests: &Mutex<WalletRequests>,
) -> Result<Option<WalletHistory>, Error> {
    let url = format!("/networks/solana/wallets/{address}/trades");
    let start = (as_of - PERIODS[2] * DAY_SECONDS).to_string();
    let end = as_of.to_string();
    let mut next = None;
    let mut trades = Vec::new();
    for _ in 0..MAX_TRADE_PAGES {
        if !requests.lock().await.reserve().await {
            return Ok(None);
        }
        let mut params = vec![
            ("from", start.as_str()),
            ("to", end.as_str()),
            ("per_page", "300"),
        ];
        if let Some(cursor) = next.as_deref() {
            params.push(("cursor", cursor));
        }
        let page: WalletTrades = client.pro_onchain(&url, &params).await?;
        trades.extend(page.data);
        if page.meta.next_cursor.is_none() {
            return Ok(replay::calculate(trades, address, as_of));
        }
        if next == page.meta.next_cursor {
            return Err(Error::Payload);
        }
        next = page.meta.next_cursor;
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn stats(pnl: i64, wins: u64) -> WindowStats {
        WindowStats {
            realized_pnl_usd: pnl.into(),
            winning_tokens: wins,
            sold_tokens: 10,
        }
    }

    #[test]
    fn ranks_only_profitable_wallets_for_each_period_before_limiting_rows() {
        let mut histories: HashMap<_, _> = (0..=BOARD_SIZE)
            .map(|index| {
                (
                    format!("wallet-{index}"),
                    WalletHistory {
                        stats: [stats(index as i64 + 1, 5); 3],
                        replays: [Replay::default(); 3],
                    },
                )
            })
            .collect();
        histories.insert(
            "high-win-rate".into(),
            WalletHistory {
                stats: [stats(-100, 9), stats(12, 9), stats(0, 9)],
                replays: [Replay::default(); 3],
            },
        );

        for (index, days) in PERIODS.into_iter().enumerate() {
            let ranked = rank_window(&histories, index);
            assert_eq!(ranked.days, days);
            assert_eq!(ranked.traders.len(), BOARD_SIZE);
            assert!(
                ranked
                    .traders
                    .iter()
                    .all(|row| row.stats.realized_pnl_usd > Decimal::ZERO)
            );
            let expected = if days == 7 {
                "high-win-rate".to_owned()
            } else {
                format!("wallet-{BOARD_SIZE}")
            };
            assert_eq!(ranked.traders[0].address, expected);
        }
    }

    #[test]
    fn cleans_old_leaderboard_snapshots_before_serving_them() {
        let traders = json!([
            { "address": "negative", "realizedPnlUsd": "-1", "winningTokens": 9, "soldTokens": 10 },
            { "address": "zero", "realizedPnlUsd": "0", "winningTokens": 8, "soldTokens": 10 },
            { "address": "positive", "realizedPnlUsd": "1", "winningTokens": 5, "soldTokens": 10 }
        ]);
        let saved = json!({
            "fetched_at": 120,
            "board": {
                "asOf": 100,
                "poolsSampled": 12,
                "windows": PERIODS.map(|days| json!({ "days": days, "traders": traders }))
            },
            "replays": {}
        });
        let mut snapshot = read_cached_board(&serde_json::to_vec(&saved).unwrap(), 125).unwrap();
        assert_eq!(snapshot.board.as_of, 100);
        assert_eq!(snapshot.refresh_after(), 120);
        snapshot.ranking_limit = BOARD_SIZE;
        snapshot.discovery_version = DISCOVERY_VERSION;
        assert_eq!(snapshot.refresh_after(), 120 + 3_600);
        for window in snapshot.board.windows {
            assert_eq!(window.traders.len(), 1);
            assert_eq!(window.traders[0].address, "positive");
        }
    }
}
