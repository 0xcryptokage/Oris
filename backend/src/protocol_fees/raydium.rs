use std::collections::HashMap;

use reqwest::Client;
use rust_decimal::Decimal;
use serde::Deserialize;

use crate::{Pool, coingecko::MarketNumber};

use super::{Rates, field, fraction};

pub(super) const AMM_V4_PROGRAM: &str = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const CLMM_PROGRAM: &str = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
const CPMM_PROGRAM: &str = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const POOL_CONFIGS: &str = "https://api-v3.raydium.io/pools/info/ids";
const RATE_DENOMINATOR: u64 = 1_000_000;

#[derive(Deserialize)]
struct ConfigResponse {
    success: bool,
    data: Option<Vec<Option<ConfiguredPool>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ConfiguredPool {
    id: String,
    program_id: String,
    mint_a: Mint,
    mint_b: Mint,
    tvl: Option<MarketNumber>,
    has_dynamic_fee: Option<bool>,
    config: Option<FeeConfig>,
}

#[derive(Deserialize)]
struct Mint {
    address: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeeConfig {
    trade_fee_rate: u64,
    protocol_fee_rate: u64,
    fund_fee_rate: u64,
    creator_fee_rate: Option<u64>,
}

pub(super) async fn read_configs(
    client: &Client,
    addresses: &[String],
) -> reqwest::Result<HashMap<String, ConfiguredPool>> {
    if addresses.is_empty() {
        return Ok(HashMap::new());
    }
    let response: ConfigResponse = client
        .get(POOL_CONFIGS)
        .query(&[("ids", addresses.join(","))])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    if !response.success {
        return Ok(HashMap::new());
    }
    Ok(response
        .data
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .map(|pool| (pool.id.clone(), pool))
        .collect())
}

impl ConfiguredPool {
    pub(super) fn liquidity(&self, pool: &Pool) -> Option<Decimal> {
        if !matches!(
            self.program_id.as_str(),
            AMM_V4_PROGRAM | CLMM_PROGRAM | CPMM_PROGRAM
        ) || !pool.has_mints(&self.mint_a.address, &self.mint_b.address)
        {
            return None;
        }
        self.tvl.clone()?.parse()
    }

    pub(super) fn rates(&self, pool: &Pool) -> Option<(Rates, bool)> {
        if !pool.has_mints(&self.mint_a.address, &self.mint_b.address)
            || self.has_dynamic_fee != Some(false)
        {
            return None;
        }
        let config = self.config.as_ref()?;
        let include_swap_fee = match self.program_id.as_str() {
            CLMM_PROGRAM => true,
            CPMM_PROGRAM => config.creator_fee_rate == Some(0),
            _ => return None,
        };
        let withheld = config.protocol_fee_rate.checked_add(config.fund_fee_rate)?;
        if config.trade_fee_rate >= RATE_DENOMINATOR || withheld > RATE_DENOMINATOR {
            return None;
        }
        let total = Decimal::new(config.trade_fee_rate as i64, 6);
        let lp = total * Decimal::new((RATE_DENOMINATOR - withheld) as i64, 6);
        Some((Rates { total, lp }, include_swap_fee))
    }
}

pub(super) fn legacy_rates(data: &[u8]) -> Option<Rates> {
    // AMM v4's AMMInfo layout stores the protocol PnL share before the gross swap fee.
    if data.len() != 752 || u64::from_le_bytes(field(data, 0)?) == 0 {
        return None;
    }
    let protocol_share = fraction(data, 160)?;
    let total = fraction(data, 176)?;
    Some(Rates {
        total,
        lp: total * (Decimal::ONE - protocol_share),
    })
}
