mod coinbase;
mod direction;
mod signals;
mod trades;
mod window;

use std::{sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, header},
    routing::get,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, RwLock, watch};

use crate::{CoinGecko, Source, coingecko::Error, now};

const ORCA_BTC_POOL: &str = "HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM";
const METEORA_BTC_POOL: &str = "7ubS3GccjhQY99AYNKXjNJqnXjaokEdfdV915xnCb96r";
const ZERO_FI_BTC_POOL: &str = "J2gBtnqvzBkWEeNHKrph5WRckxD1waWhVEjRUrUhGhjc";
const BTC_POOLS: [&str; 3] = [ORCA_BTC_POOL, METEORA_BTC_POOL, ZERO_FI_BTC_POOL];
const CANDLE_SECONDS: u64 = 15;
const MAX_CANDLE_AGE: u64 = 120;

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Point {
    time: u64,
    price: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Candle {
    end_ms: u64,
    close: f64,
}

#[derive(Clone)]
struct ForecastState {
    candles: Arc<RwLock<Option<ForecastInputs>>>,
    update: Arc<Notify>,
    history: watch::Receiver<coinbase::History>,
    trades: Arc<trades::TradeStream>,
    locked: watch::Receiver<window::ForecastRecord>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ForecastInputs {
    valid_until: u64,
    candles: Vec<Candle>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Bootstrap {
    bitcoin: coinbase::History,
    round: window::Round,
}

pub(crate) fn routes(gecko: CoinGecko) -> Router {
    let (trade_routes, trades) = trades::routes(gecko.stream_key());
    let (published, locked) = watch::channel(window::restore());
    let state = ForecastState {
        candles: Arc::new(RwLock::new(None)),
        update: Arc::new(Notify::new()),
        history: coinbase::history(),
        trades,
        locked,
    };
    if matches!(gecko.source(), Source::CoinGecko) {
        tokio::spawn(keep_inputs_warm(
            gecko.clone(),
            Arc::clone(&state.candles),
            Arc::clone(&state.update),
        ));
        tokio::spawn(window::publish(state.clone(), published, gecko));
    }
    Router::new()
        .route("/forecast", get(snapshot))
        .route("/forecast/bootstrap", get(bootstrap))
        .route("/forecast/window", get(current_round))
        .with_state(state)
        .merge(trade_routes)
}

async fn snapshot(State(state): State<ForecastState>) -> Json<Option<ForecastInputs>> {
    Json(current_inputs(&state).await)
}

async fn bootstrap(State(state): State<ForecastState>) -> impl axum::response::IntoResponse {
    let bitcoin = state.history.borrow().clone();
    let round = window::current(&state.locked, &bitcoin);
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(Bootstrap { bitcoin, round }),
    )
}

async fn current_round(State(state): State<ForecastState>) -> impl axum::response::IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(window::current(&state.locked, &state.history.borrow())),
    )
}

async fn current_inputs(state: &ForecastState) -> Option<ForecastInputs> {
    state.update.notify_one();
    state
        .candles
        .read()
        .await
        .as_ref()
        .filter(|inputs| inputs.valid_until > now() * 1_000)
        .cloned()
}

async fn keep_inputs_warm(
    gecko: CoinGecko,
    candles: Arc<RwLock<Option<ForecastInputs>>>,
    update: Arc<Notify>,
) {
    loop {
        update.notified().await;
        let delay = match refresh_inputs(&gecko).await {
            Ok(Some(inputs)) => {
                let mut cached = candles.write().await;
                if cached
                    .as_ref()
                    .is_none_or(|old| old.valid_until <= inputs.valid_until)
                {
                    *cached = Some(inputs);
                }
                Duration::from_secs(25)
            }
            Ok(None) => Duration::from_secs(8),
            Err(error) => Duration::from_secs(15).max(error.retry_after().unwrap_or_default()),
        };
        // Collapse simultaneous page requests and respect the upstream refresh interval.
        tokio::time::sleep(delay).await;
    }
}

#[derive(Deserialize)]
struct CandleResponse {
    data: CandleData,
}

#[derive(Deserialize)]
struct CandleData {
    attributes: CandleAttributes,
}

#[derive(Deserialize)]
struct CandleAttributes {
    ohlcv_list: Vec<(u64, f64, f64, f64, f64, f64)>,
}

async fn refresh_inputs(client: &CoinGecko) -> Result<Option<ForecastInputs>, Error> {
    for pool in BTC_POOLS {
        match tokio::time::timeout(Duration::from_secs(5), pool_candles(client, pool)).await {
            Ok(Ok(Some(inputs))) => return Ok(Some(inputs)),
            Ok(Err(
                error @ Error::Status(
                    StatusCode::TOO_MANY_REQUESTS
                    | StatusCode::UNAUTHORIZED
                    | StatusCode::FORBIDDEN,
                    _,
                ),
            )) => return Err(error),
            Ok(Err(error)) => tracing::debug!(%error, pool, "BTC forecast candles unavailable"),
            Err(_) => tracing::debug!(pool, "BTC forecast candle request timed out"),
            Ok(Ok(None)) => {}
        }
    }
    Ok(None)
}

async fn pool_candles(client: &CoinGecko, pool: &str) -> Result<Option<ForecastInputs>, Error> {
    let time = now();
    let candles: Vec<_> = pool_bars(client, pool, "40", time)
        .await?
        .into_iter()
        .map(|bar| Candle {
            end_ms: bar.end * 1000,
            close: bar.close,
        })
        .collect();
    let Some(latest) = candles.last() else {
        return Ok(None);
    };
    let valid_until = latest.end_ms + MAX_CANDLE_AGE * 1_000;
    if valid_until <= time * 1_000 || candles.len() < 7 {
        return Ok(None);
    }
    Ok(Some(ForecastInputs {
        valid_until,
        candles,
    }))
}

async fn pool_bars(
    client: &CoinGecko,
    pool: &str,
    limit: &str,
    time: u64,
) -> Result<Vec<direction::Bar>, Error> {
    let data: CandleResponse = client
        .pro_onchain(
            &format!("/networks/solana/pools/{pool}/ohlcv/second"),
            &[
                ("aggregate", "15"),
                ("limit", limit),
                ("include_empty_intervals", "true"),
                ("currency", "usd"),
            ],
        )
        .await?;
    let mut candles: Vec<_> = data
        .data
        .attributes
        .ohlcv_list
        .into_iter()
        .filter_map(|(start, _, _, _, close, volume)| {
            let end = start.checked_add(CANDLE_SECONDS)?;
            (end <= time && close > 0.0 && close.is_finite() && volume >= 0.0)
                .then_some(direction::Bar { end, close, volume })
        })
        .collect();
    candles.sort_by_key(|candle| candle.end);
    candles.dedup_by_key(|candle| candle.end);
    Ok(candles)
}
