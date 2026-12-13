mod orca;
mod raydium;

use std::collections::HashMap;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::Client;
use rust_decimal::Decimal;
use serde::Deserialize;
use tokio::task::JoinSet;

use crate::{
    Pool,
    coingecko::MarketNumber,
    fee_apr::{Basis, LpFees, for_volume},
};

const SOLANA_RPC: &str = "https://api.mainnet.solana.com";
pub(crate) const METEORA_POOLS: &str = "https://dlmm.datapi.meteora.ag/pools";
pub(super) const WHIRLPOOL_PROGRAM: &str = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const ORCA_SWAP_PROGRAM: &str = "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP";
pub(super) const METEORA_PROGRAM: &str = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const PUMP_SWAP_PROGRAM: &str = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const PUMP_FEE_PROGRAM: &str = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
const PUMP_USDC_POOL: &str = "2uF4Xh61rDwxnG9woyxsVQP7zuA6kLFpb3NvnRQeoiSd";
const PUMP_SWAP_FEE_CONFIG: &str = "5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx";

const WHIRLPOOL_ACCOUNT: [u8; 8] = [63, 149, 209, 12, 225, 128, 99, 9];
const METEORA_PAIR_ACCOUNT: [u8; 8] = [33, 11, 49, 98, 181, 101, 177, 13];
const PUMP_POOL_ACCOUNT: [u8; 8] = [241, 154, 109, 4, 17, 177, 109, 188];
const PUMP_FEE_ACCOUNT: [u8; 8] = [143, 52, 146, 187, 219, 123, 76, 155];
// This tracked pool's creator differs from the Pump program's pool-authority PDA for PUMP.
const PUMP_USDC_CREATOR: [u8; 32] = [
    24, 41, 122, 25, 29, 42, 146, 149, 64, 211, 34, 206, 54, 211, 195, 25, 84, 200, 115, 115, 6,
    228, 233, 171, 175, 80, 101, 238, 23, 133, 232, 163,
];

pub(crate) async fn enrich(client: &Client, pools: &mut [Pool]) {
    let raydium_addresses: Vec<_> = pools
        .iter()
        .filter(|pool| {
            matches!(
                pool.dex_id.as_str(),
                "raydium" | "raydium-clmm" | "raydium-cpmm"
            )
        })
        .map(|pool| pool.address.clone())
        .collect();
    let ((), configured) = tokio::join!(
        enrich_onchain(client, pools),
        raydium::read_configs(client, &raydium_addresses),
    );
    match configured {
        Ok(by_address) => {
            for pool in pools {
                if let Some(report) = by_address.get(&pool.address) {
                    check_liquidity(pool, report.liquidity(pool));
                    if let Some((rates, include_swap_fee)) = report.rates(pool) {
                        apply_volume_rate(pool, rates, include_swap_fee);
                    }
                }
            }
        }
        Err(error) => tracing::warn!(%error, "could not fetch Raydium pool fee settings"),
    }
}

async fn enrich_onchain(client: &Client, pools: &mut [Pool]) {
    let mut addresses: Vec<_> = pools
        .iter()
        .filter(|pool| {
            pool.lp_fees.is_none()
                && (matches!(pool.dex_id.as_str(), "orca" | "raydium")
                    || pool.dex_id.starts_with("meteora")
                    || pool.address == PUMP_USDC_POOL)
        })
        .map(|pool| pool.address.clone())
        .collect();
    if addresses.is_empty() {
        return;
    }
    if addresses.iter().any(|address| address == PUMP_USDC_POOL) {
        addresses.push(PUMP_SWAP_FEE_CONFIG.to_owned());
    }
    let accounts = match read_accounts(client, &addresses).await {
        Ok(response) => response
            .result
            .filter(|result| result.value.len() == addresses.len()),
        Err(error) => {
            tracing::warn!(%error, "could not read Solana pool fee accounts");
            return;
        }
    };
    let Some(accounts) = accounts else {
        tracing::warn!("Solana RPC returned no usable batch of pool fee accounts");
        return;
    };
    let accounts: HashMap<_, _> = addresses
        .into_iter()
        .zip(accounts.value)
        .filter_map(|(address, account)| Some((address, account?)))
        .collect();

    let mut meteora = JoinSet::new();
    let mut adaptive_orca = JoinSet::new();
    for (index, pool) in pools.iter_mut().enumerate() {
        let Some(account) = accounts.get(&pool.address) else {
            continue;
        };
        let Some(data) = account.decode() else {
            continue;
        };
        // CoinGecko groups several pool programs under each of these exchange IDs.
        if matches!(pool.dex_id.as_str(), "orca" | "meteora") {
            pool.liquidity_url =
                crate::pool_links::liquidity_url(&pool.dex_id, &pool.address, Some(&account.owner));
        }
        if account.owner == METEORA_PROGRAM && data.starts_with(&METEORA_PAIR_ACCOUNT) {
            pool.lp_fees = Some(LpFees::Meteora);
            let client = client.clone();
            let address = pool.address.clone();
            meteora.spawn(async move { (index, read_meteora_fees(&client, &address).await) });
            continue;
        }
        if account.owner == WHIRLPOOL_PROGRAM
            && let Some(protocol_fee) = adaptive_protocol_fee(&data)
        {
            let client = client.clone();
            let address = pool.address.clone();
            adaptive_orca.spawn(async move {
                (
                    index,
                    protocol_fee,
                    orca::read_stats(&client, &address).await,
                )
            });
            continue;
        }
        let rates = match account.owner.as_str() {
            WHIRLPOOL_PROGRAM => whirlpool_rates(&data),
            ORCA_SWAP_PROGRAM => orca_swap_rates(&data),
            raydium::AMM_V4_PROGRAM => raydium::legacy_rates(&data),
            PUMP_SWAP_PROGRAM if pool.address == PUMP_USDC_POOL => accounts
                .get(PUMP_SWAP_FEE_CONFIG)
                .filter(|config| config.owner == PUMP_FEE_PROGRAM)
                .and_then(|config| pump_flat_rates(&data, &config.decode()?)),
            _ => None,
        };
        if let Some(rates) = rates {
            apply_volume_rate(pool, rates, true);
        }
    }
    while let Some(result) = meteora.join_next().await {
        match result {
            Ok((index, Ok(report))) => {
                let pool = &mut pools[index];
                if report.matches(pool) {
                    check_liquidity(pool, report.tvl.clone().and_then(MarketNumber::parse));
                    if let Some((fees, volume)) = report.lp_fees() {
                        apply_observed_rate(pool, fees, volume);
                    }
                }
            }
            Ok((index, Err(error))) => {
                tracing::warn!(%error, pool = %pools[index].address, "could not fetch Meteora fee totals")
            }
            Err(error) => tracing::warn!(%error, "Meteora fee request task failed"),
        }
    }
    while let Some(result) = adaptive_orca.join_next().await {
        match result {
            Ok((index, protocol_fee, Ok((report, as_of)))) => {
                report.apply(&mut pools[index], as_of, protocol_fee);
            }
            Ok((index, _, Err(error))) => {
                tracing::warn!(%error, pool = %pools[index].address, "could not fetch Orca fee totals");
            }
            Err(error) => tracing::warn!(%error, "Orca fee request task failed"),
        }
    }
}

fn apply_volume_rate(pool: &mut Pool, rates: Rates, include_swap_fee: bool) {
    pool.lp_fees = Some(LpFees::VolumeRate(rates.lp));
    if include_swap_fee {
        pool.swap_fee_percent = Some(rates.total * Decimal::ONE_HUNDRED);
    }
    apply_apr(pool, rates.lp, Basis::VolumeEstimate);
}

fn apply_observed_rate(pool: &mut Pool, fees: Decimal, volume: Decimal) {
    if let Some(rate) = fees.checked_div(volume) {
        apply_apr(pool, rate, Basis::ObservedRate);
    } else if fees.is_zero() && pool.volume24h_usd == Some(Decimal::ZERO) {
        apply_apr(pool, Decimal::ZERO, Basis::ObservedRate);
    }
}

fn apply_apr(pool: &mut Pool, lp_rate: Decimal, basis: Basis) {
    pool.lp_fee_rate_percent = Some(lp_rate * Decimal::ONE_HUNDRED);
    pool.fee_apr_percent = for_volume(pool.volume24h_usd, lp_rate, pool.liquidity_usd);
    pool.fee_apr_basis = pool.fee_apr_percent.map(|_| basis);
}

fn check_liquidity(pool: &mut Pool, venue_tvl: Option<Decimal>) {
    let (Some(liquidity), Some(venue_tvl)) = (pool.liquidity_usd, venue_tvl) else {
        return;
    };
    if liquidity > Decimal::ZERO
        && venue_tvl > Decimal::ZERO
        && liquidity.max(venue_tvl) / Decimal::from(10) > liquidity.min(venue_tvl)
    {
        tracing::warn!(pool = %pool.address, %liquidity, %venue_tvl, "pool liquidity differs from venue by more than tenfold");
        pool.liquidity_usd = None;
        pool.fee_apr_percent = None;
        pool.fee_apr_basis = None;
    }
}

#[derive(Deserialize)]
struct AccountResponse {
    result: Option<AccountBatch>,
}

#[derive(Deserialize)]
struct AccountBatch {
    value: Vec<Option<SolanaAccount>>,
}

#[derive(Deserialize)]
struct SolanaAccount {
    owner: String,
    executable: bool,
    data: (String, String),
}

impl SolanaAccount {
    fn decode(&self) -> Option<Vec<u8>> {
        if self.executable || self.data.1 != "base64" {
            return None;
        }
        STANDARD.decode(&self.data.0).ok()
    }
}

async fn read_accounts(client: &Client, addresses: &[String]) -> reqwest::Result<AccountResponse> {
    client
        .post(SOLANA_RPC)
        .json(&serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "getMultipleAccounts",
            "params": [addresses, { "commitment": "finalized", "encoding": "base64" }],
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await
}

#[derive(Deserialize)]
struct MeteoraFeeReport {
    address: String,
    is_blacklisted: bool,
    token_x: MeteoraToken,
    token_y: MeteoraToken,
    tvl: Option<MarketNumber>,
    fees: FeeWindow,
    protocol_fees: FeeWindow,
    volume: FeeWindow,
}

#[derive(Deserialize)]
struct MeteoraToken {
    address: String,
}

#[derive(Deserialize)]
struct FeeWindow {
    #[serde(rename = "24h")]
    day: Option<MarketNumber>,
}

impl MeteoraFeeReport {
    fn matches(&self, pool: &Pool) -> bool {
        self.address == pool.address
            && !self.is_blacklisted
            && pool.has_mints(&self.token_x.address, &self.token_y.address)
    }

    fn lp_fees(self) -> Option<(Decimal, Decimal)> {
        // DLMM reports its LP trading fees and protocol fees as separate series.
        let fees = self.fees.day?.parse()?;
        let protocol = self.protocol_fees.day?.parse()?;
        let volume = self.volume.day?.parse()?;
        (fees.checked_add(protocol)? <= volume).then_some((fees, volume))
    }
}

async fn read_meteora_fees(client: &Client, address: &str) -> reqwest::Result<MeteoraFeeReport> {
    client
        .get(format!("{METEORA_POOLS}/{address}"))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await
}

struct Rates {
    total: Decimal,
    lp: Decimal,
}

fn whirlpool_rates(data: &[u8]) -> Option<Rates> {
    // Orca Whirlpool Borsh layout: tick spacing, fee tier seed, swap and protocol fee.
    let spacing = u16::from_le_bytes(field(data, 41)?);
    let tier = u16::from_le_bytes(field(data, 43)?);
    let swap = u16::from_le_bytes(field(data, 45)?);
    let protocol = u16::from_le_bytes(field(data, 47)?);
    if !data.starts_with(&WHIRLPOOL_ACCOUNT)
        || spacing == 0
        || tier != spacing
        || swap > 60_000
        || protocol > 2_500
    {
        return None;
    }
    let total = Decimal::new(swap.into(), 6);
    let lp = total * (Decimal::ONE - Decimal::new(protocol.into(), 4));
    Some(Rates { total, lp })
}

fn adaptive_protocol_fee(data: &[u8]) -> Option<u16> {
    if !data.starts_with(&WHIRLPOOL_ACCOUNT) {
        return None;
    }
    let spacing = u16::from_le_bytes(field(data, 41)?);
    let tier = u16::from_le_bytes(field(data, 43)?);
    let protocol = u16::from_le_bytes(field(data, 47)?);
    (spacing > 0 && spacing != tier && protocol <= 2_500).then_some(protocol)
}

fn orca_swap_rates(data: &[u8]) -> Option<Rates> {
    // Versioned SPL Token Swap layout. Trading fees go to LPs and owner trade fees are separate.
    if data.len() != 324 || !data.starts_with(&[1, 1]) {
        return None;
    }
    let lp = fraction(data, 227)?;
    let owner = fraction(data, 243)?;
    let total = lp + owner;
    (total < Decimal::ONE).then_some(Rates { total, lp })
}

fn pump_flat_rates(pool: &[u8], config: &[u8]) -> Option<Rates> {
    // The flat schedule applies to this verified non-canonical pool.
    if !pool.starts_with(&PUMP_POOL_ACCOUNT)
        || field::<32>(pool, 11)? != PUMP_USDC_CREATOR
        || !config.starts_with(&PUMP_FEE_ACCOUNT)
    {
        return None;
    }
    let lp = u64::from_le_bytes(field(config, 41)?);
    let protocol = u64::from_le_bytes(field(config, 49)?);
    let creator = u64::from_le_bytes(field(config, 57)?);
    let total = lp.checked_add(protocol)?.checked_add(creator)?;
    (total < 10_000 && creator == 0).then(|| Rates {
        total: Decimal::from(total) / Decimal::from(10_000),
        lp: Decimal::from(lp) / Decimal::from(10_000),
    })
}

fn fraction(data: &[u8], offset: usize) -> Option<Decimal> {
    let numerator = u64::from_le_bytes(field(data, offset)?);
    let denominator = u64::from_le_bytes(field(data, offset + 8)?);
    if numerator == 0 {
        return Some(Decimal::ZERO);
    }
    if numerator >= denominator {
        return None;
    }
    Decimal::from(numerator).checked_div(Decimal::from(denominator))
}

fn field<const N: usize>(data: &[u8], offset: usize) -> Option<[u8; N]> {
    data.get(offset..offset + N)?.try_into().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whirlpools_apply_fraction_of_swap_fee_and_skip_adaptive_tiers() {
        let mut data = [0; 653];
        data[..8].copy_from_slice(&WHIRLPOOL_ACCOUNT);
        data[41..43].copy_from_slice(&4_u16.to_le_bytes());
        data[43..45].copy_from_slice(&4_u16.to_le_bytes());
        data[45..47].copy_from_slice(&400_u16.to_le_bytes());
        data[47..49].copy_from_slice(&1_300_u16.to_le_bytes());
        let rates = whirlpool_rates(&data).unwrap();
        assert_eq!(rates.total, Decimal::new(4, 4));
        assert_eq!(rates.lp, Decimal::new(348, 6));
        data[43..45].copy_from_slice(&128_u16.to_le_bytes());
        assert!(whirlpool_rates(&data).is_none());
        assert!(whirlpool_rates(&data[..47]).is_none());
    }

    #[test]
    fn legacy_orca_swap_excludes_owner_trade_fees_and_pump_uses_flat_lp_bps() {
        let mut orca = [0; 324];
        orca[..2].copy_from_slice(&[1, 1]);
        for (offset, value) in [(227, 6_u64), (235, 10_000), (243, 1), (251, 10_000)] {
            orca[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
        }
        let rates = orca_swap_rates(&orca).unwrap();
        assert_eq!(rates.total, Decimal::new(7, 4));
        assert_eq!(rates.lp, Decimal::new(6, 4));

        let mut pool = [0; 301];
        pool[..8].copy_from_slice(&PUMP_POOL_ACCOUNT);
        pool[11..43].copy_from_slice(&PUMP_USDC_CREATOR);
        let mut config = [0; 65];
        config[..8].copy_from_slice(&PUMP_FEE_ACCOUNT);
        config[41..49].copy_from_slice(&25_u64.to_le_bytes());
        config[49..57].copy_from_slice(&5_u64.to_le_bytes());
        let rates = pump_flat_rates(&pool, &config).unwrap();
        assert_eq!(rates.total, Decimal::new(30, 4));
        assert_eq!(rates.lp, Decimal::new(25, 4));
        pool[11] = 0;
        assert!(pump_flat_rates(&pool, &config).is_none());
    }
}
