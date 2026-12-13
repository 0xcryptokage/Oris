use std::time::UNIX_EPOCH;

use reqwest::{Client, header};
use rust_decimal::Decimal;
use serde::Deserialize;

use crate::{Pool, coingecko::MarketNumber, fee_apr::LpFees, now};

use super::{apply_observed_rate, check_liquidity};

const POOLS: &str = "https://api.orca.so/v2/solana/pools";

#[derive(Deserialize)]
struct Response {
    data: Whirlpool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Whirlpool {
    address: String,
    token_mint_a: String,
    token_mint_b: String,
    adaptive_fee_enabled: bool,
    protocol_fee_rate: u16,
    tvl_usdc: Option<MarketNumber>,
    stats: Stats,
}

#[derive(Deserialize)]
struct Stats {
    #[serde(rename = "24h")]
    day: Option<Window>,
    #[serde(rename = "7d")]
    week: Option<Window>,
    #[serde(rename = "30d")]
    month: Option<Window>,
}

#[derive(Deserialize)]
struct Window {
    volume: Option<MarketNumber>,
    fees: Option<MarketNumber>,
}

impl Window {
    fn lp_fees(self, lp_share: Decimal) -> Option<(Decimal, Decimal)> {
        let volume = self.volume?.parse()?;
        let gross_fees = self.fees?.parse()?;
        (gross_fees <= volume).then(|| (gross_fees * lp_share, volume))
    }
}

impl Whirlpool {
    pub(super) fn apply(self, pool: &mut Pool, as_of: u64, protocol_fee: u16) {
        if self.address != pool.address
            || !pool.has_mints(&self.token_mint_a, &self.token_mint_b)
            || !self.adaptive_fee_enabled
            || self.protocol_fee_rate != protocol_fee
        {
            return;
        }
        check_liquidity(pool, self.tvl_usdc.and_then(|value| value.parse()));
        // Orca reports gross swap fees. Reduce each window by the on-chain protocol cut.
        let lp_share = Decimal::ONE - Decimal::new(protocol_fee.into(), 4);
        let day = self.stats.day.and_then(|window| window.lp_fees(lp_share));
        if let Some((fees, volume)) = day {
            apply_observed_rate(pool, fees, volume);
        }
        let fees = [
            day.map(|(fees, _)| fees),
            self.stats
                .week
                .and_then(|window| window.lp_fees(lp_share))
                .map(|(fees, _)| fees),
            self.stats
                .month
                .and_then(|window| window.lp_fees(lp_share))
                .map(|(fees, _)| fees),
        ];
        pool.lp_fees = Some(LpFees::Orca { fees, as_of });
    }
}

pub(super) async fn read_stats(
    client: &Client,
    address: &str,
) -> reqwest::Result<(Whirlpool, u64)> {
    let response = client
        .get(format!("{POOLS}/{address}"))
        .send()
        .await?
        .error_for_status()?;
    let as_of = response
        .headers()
        .get(header::DATE)
        .and_then(|date| date.to_str().ok())
        .and_then(|date| httpdate::parse_http_date(date).ok())
        .and_then(|date| date.duration_since(UNIX_EPOCH).ok())
        .map_or_else(now, |duration| duration.as_secs().min(now()));
    let response: Response = response.json().await?;
    Ok((response.data, as_of))
}
