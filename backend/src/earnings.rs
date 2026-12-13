use std::{collections::BTreeMap, time::Duration};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::get,
};
use moka::future::Cache;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

use crate::{
    CoinGecko, MarketState, Pool, Source,
    coingecko::{Error, MarketNumber, is_solana_address},
    fee_apr::{Basis, LpFees},
    now,
    protocol_fees::{self, METEORA_POOLS},
};

const HOUR: u64 = 3600;
const DAY: u64 = 24 * HOUR;
const PERIODS: [u64; 3] = [1, 7, 30];
const HISTORY_HOURS: u64 = PERIODS[2] * 24;
const INDEXING_DELAY: u64 = 5 * 60;
const MAX_HISTORY_LAG: u64 = DAY;
const MAX_RESERVE_AGE: u64 = 15 * 60;

#[derive(Clone)]
struct WindowTotals {
    amounts: [Option<Decimal>; PERIODS.len()],
    as_of: u64,
}

#[derive(Clone)]
struct EarningsState {
    coingecko: CoinGecko,
    protocol: Option<reqwest::Client>,
    market: MarketState,
    searched_pools: Cache<String, Option<(Pool, u64)>>,
    history: Cache<(String, u64, u64), WindowTotals>,
}

pub(crate) fn routes(
    coingecko: CoinGecko,
    protocol: Option<reqwest::Client>,
    market: MarketState,
) -> Router {
    let state = EarningsState {
        coingecko,
        protocol,
        market,
        searched_pools: Cache::builder()
            .max_capacity(128)
            .time_to_live(Duration::from_secs(180))
            .build(),
        history: Cache::builder()
            .max_capacity(48)
            .time_to_live(Duration::from_secs(2 * HOUR))
            .build(),
    };
    Router::new()
        .route("/earnings/{address}", get(estimate))
        .with_state(state)
}

#[derive(Deserialize)]
struct EstimateQuery {
    deposit: String,
    days: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FeeEstimate {
    amount_usd: Decimal,
    as_of: u64,
    liquidity_as_of: u64,
    basis: Basis,
}

async fn estimate(
    State(state): State<EarningsState>,
    Path(address): Path<String>,
    Query(query): Query<EstimateQuery>,
) -> Result<Json<Option<FeeEstimate>>, StatusCode> {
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
    if !matches!(state.coingecko.source(), Source::CoinGecko) {
        return Ok(Json(None));
    }
    let tracked_pool = {
        let market = state.market.read().await;
        market
            .markets
            .as_ref()
            .filter(|snapshot| now().saturating_sub(snapshot.fetched_at) <= MAX_RESERVE_AGE)
            .and_then(|snapshot| {
                snapshot
                    .pools
                    .iter()
                    .find(|pool| pool.address == address)
                    .map(|pool| (pool.clone(), snapshot.fetched_at))
            })
    };
    let resolved = if let Some(pool) = tracked_pool {
        Some(pool)
    } else {
        state
            .searched_pools
            .try_get_with(address.clone(), async {
                match state.coingecko.pools(&[&address]).await {
                    Ok(mut pools) => {
                        if let Some(client) = &state.protocol {
                            protocol_fees::enrich(client, &mut pools).await;
                        }
                        Ok(pools.pop().map(|pool| (pool, now())))
                    }
                    Err(Error::Empty | Error::Status(StatusCode::NOT_FOUND, _)) => Ok(None),
                    Err(error) => Err(error),
                }
            })
            .await
            .map_err(|error| {
                tracing::warn!(%error, "could not load pool for earnings estimate");
                StatusCode::BAD_GATEWAY
            })?
    };
    let (pool, liquidity_as_of) = resolved.ok_or(StatusCode::NOT_FOUND)?;
    let (Some(liquidity), Some(lp_fees)) = (pool.liquidity_usd, pool.lp_fees) else {
        return Ok(Json(None));
    };
    if liquidity <= Decimal::ZERO {
        return Ok(Json(None));
    }

    let Some((fees, basis, as_of)) = history_for_period(&state, &address, lp_fees, period).await?
    else {
        return Ok(Json(None));
    };
    let amount_usd = deposit_share(fees, liquidity, deposit).ok_or(StatusCode::BAD_REQUEST)?;
    Ok(Json(Some(FeeEstimate {
        amount_usd,
        as_of,
        liquidity_as_of,
        basis,
    })))
}

async fn history_for_period(
    state: &EarningsState,
    address: &str,
    lp_fees: LpFees,
    period: usize,
) -> Result<Option<(Decimal, Basis, u64)>, StatusCode> {
    if let LpFees::Orca { fees, as_of } = lp_fees {
        return Ok(fees[period]
            .filter(|_| now().saturating_sub(as_of) <= MAX_RESERVE_AGE)
            .map(|amount| (amount, Basis::ObservedLpFees, as_of)));
    }

    let end = now().saturating_sub(INDEXING_DELAY) / HOUR * HOUR;
    let venue_days = if matches!(lp_fees, LpFees::Meteora) {
        PERIODS[period] + MAX_HISTORY_LAG / DAY
    } else {
        0
    };
    let totals = state
        .history
        .try_get_with((address.to_owned(), end, venue_days), async {
            let rows = if venue_days == 0 {
                state
                    .coingecko
                    .hourly_pool_volume(address, end, HISTORY_HOURS)
                    .await
                    .map_err(|error| error.to_string())?
            } else {
                meteora_hourly_fees(
                    state
                        .protocol
                        .as_ref()
                        .ok_or("protocol client unavailable")?,
                    address,
                    end,
                    venue_days,
                )
                .await
                .map_err(|error| error.to_string())?
            };
            totals_for_windows(rows, end).ok_or_else(|| "duplicate hourly records".to_owned())
        })
        .await
        .map_err(|error| {
            tracing::warn!(%error, pool = %address, "could not load earnings history");
            StatusCode::BAD_GATEWAY
        })?;
    Ok(totals.amounts[period].and_then(|amount| {
        if let LpFees::VolumeRate(rate) = lp_fees {
            Some((
                amount.checked_mul(rate)?,
                Basis::VolumeEstimate,
                totals.as_of,
            ))
        } else {
            Some((amount, Basis::ObservedLpFees, totals.as_of))
        }
    }))
}

fn deposit_share(fees: Decimal, liquidity: Decimal, deposit: Decimal) -> Option<Decimal> {
    let pool_share = deposit.checked_div(liquidity.checked_add(deposit)?)?;
    fees.checked_mul(pool_share)
}

fn totals_for_windows(rows: Vec<(u64, Decimal)>, target_end: u64) -> Option<WindowTotals> {
    let mut hourly = BTreeMap::new();
    for (timestamp, amount) in rows {
        if timestamp >= target_end || timestamp % HOUR != 0 {
            continue;
        }
        if hourly.insert(timestamp, amount).is_some() {
            return None;
        }
    }
    // CoinGecko can stop at the last swapped hour even with empty intervals enabled.
    // Use the latest published end and leave any gaps within the window unavailable.
    let as_of = hourly
        .last_key_value()
        .map_or(target_end, |(hour, _)| hour + HOUR);
    let amounts = PERIODS.map(|days| {
        if target_end - as_of > MAX_HISTORY_LAG {
            return None;
        }
        (as_of.checked_sub(days * DAY)?..as_of)
            .step_by(HOUR as usize)
            .try_fold(Decimal::ZERO, |total, hour| {
                total.checked_add(*hourly.get(&hour)?)
            })
    });
    Some(WindowTotals { amounts, as_of })
}

#[derive(Deserialize)]
struct MeteoraHistory {
    timeframe: String,
    data: Vec<MeteoraHour>,
}

#[derive(Deserialize)]
struct MeteoraHour {
    timestamp: u64,
    fees: MarketNumber,
    protocol_fees: MarketNumber,
    volume: MarketNumber,
}

async fn meteora_hourly_fees(
    client: &reqwest::Client,
    address: &str,
    end: u64,
    history_days: u64,
) -> reqwest::Result<Vec<(u64, Decimal)>> {
    let url = format!("{METEORA_POOLS}/{address}/volume/history");
    let mut rows = Vec::with_capacity((history_days * 24) as usize);
    // Meteora limits the range for hourly queries. Fetch adjacent, whole-hour chunks.
    for offset in (0..history_days).step_by(3) {
        let chunk_end = end - offset * DAY;
        let chunk_start = chunk_end - (history_days - offset).min(3) * DAY;
        let response: MeteoraHistory = client
            .get(&url)
            .query(&[
                ("timeframe", "1h".to_owned()),
                ("start_time", chunk_start.to_string()),
                ("end_time", (chunk_end - 1).to_string()),
            ])
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        if response.timeframe != "1h" {
            continue;
        }
        rows.extend(response.data.into_iter().filter_map(|row| {
            let fees = row.fees.parse()?;
            let protocol = row.protocol_fees.parse()?;
            let volume = row.volume.parse()?;
            // The endpoint separates LP fees from protocol fees. Never add the latter.
            ((chunk_start..chunk_end).contains(&row.timestamp) && fees + protocol <= volume)
                .then_some((row.timestamp, fees))
        }));
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn includes_explicit_zero_hours_and_requires_complete_requested_windows() {
        let end = 31 * DAY;
        let mut rows: Vec<_> = (end - HISTORY_HOURS * HOUR..end)
            .step_by(HOUR as usize)
            .map(|hour| (hour, Decimal::ONE))
            .collect();
        rows.last_mut().unwrap().1 = Decimal::ZERO;
        rows.push((end, Decimal::from(99_999)));
        assert_eq!(
            totals_for_windows(rows.clone(), end).unwrap().amounts,
            [Some(23.into()), Some(167.into()), Some(719.into())]
        );
        rows.remove(0);
        assert_eq!(
            totals_for_windows(rows.clone(), end).unwrap().amounts,
            [Some(23.into()), Some(167.into()), None]
        );
        rows.push((end - HOUR, Decimal::ZERO));
        assert!(totals_for_windows(rows, end).is_none());
    }

    #[test]
    fn uses_the_last_published_hour_without_filling_a_recent_gap_with_zeroes() {
        let target = 32 * DAY;
        let end = target - 7 * HOUR;
        let mut rows: Vec<_> = (end - HISTORY_HOURS * HOUR..end)
            .step_by(HOUR as usize)
            .map(|hour| (hour, Decimal::ONE))
            .collect();
        let totals = totals_for_windows(rows.clone(), target).unwrap();
        assert_eq!(totals.as_of, end);
        assert_eq!(
            totals.amounts,
            [Some(24.into()), Some(168.into()), Some(720.into())]
        );
        rows.remove(rows.len() - 2);
        assert_eq!(
            totals_for_windows(rows.clone(), target).unwrap().amounts,
            [None; 3]
        );
        assert_eq!(
            totals_for_windows(rows, end + DAY + HOUR).unwrap().amounts,
            [None; 3]
        );
    }

    #[test]
    fn uses_the_diluted_share_of_existing_liquidity() {
        assert_eq!(
            deposit_share(800.into(), 30_000.into(), 10_000.into()),
            Some(200.into())
        );
        assert_eq!(
            deposit_share(Decimal::ZERO, 30_000.into(), 10_000.into()),
            Some(Decimal::ZERO)
        );
    }
}
