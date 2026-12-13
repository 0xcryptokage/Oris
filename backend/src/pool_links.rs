use crate::{
    coingecko::is_solana_address,
    protocol_fees::{METEORA_PROGRAM, WHIRLPOOL_PROGRAM},
};

const METEORA_DAMM_V1: &str = "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB";

// Verified owners for the featured pools with ambiguous exchange IDs. The public
// snapshot skips the RPC batch, and a live account owner takes precedence.
fn featured_program(address: &str) -> Option<&'static str> {
    match address {
        "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"
        | "Hp53XEtt4S8SvPCXarsLSdGfZBuUr5mMmZmX2DRNXQKp"
        | "FwewVm8u6tFPGewAyHmWAqad9hmF7mvqxK4mJ7iNqqGC" => Some(WHIRLPOOL_PROGRAM),
        "HfgjZDmexhFVD28Vkb1NbQwWeXP3uDcVTLPjSGHmRHhL"
        | "6UJJapjaWALGfDckjxPk6SgMtv4fuvPsmx3WPxc9VTEx"
        | "HdsFGjjY46twFKjqHqUyT2bnRS4XCo1HaExts5CSNprU" => Some(METEORA_PROGRAM),
        _ => None,
    }
}

pub(super) fn liquidity_url(dex_id: &str, address: &str, owner: Option<&str>) -> Option<String> {
    if !is_solana_address(address) {
        return None;
    }
    let prefix = match (dex_id, owner.or_else(|| featured_program(address))) {
        ("raydium" | "raydium-cpmm", _) => {
            "https://raydium.io/liquidity/increase/?mode=add&pool_id="
        }
        ("raydium-clmm", _) => "https://raydium.io/clmm/create-position/?pool_id=",
        ("orca", Some(WHIRLPOOL_PROGRAM)) => "https://www.orca.so/pools/",
        ("meteora", Some(METEORA_PROGRAM)) => "https://app.meteora.ag/dlmm/",
        ("meteora", Some(METEORA_DAMM_V1)) => "https://app.meteora.ag/pools/",
        ("meteora-damm-v2", _) => "https://app.meteora.ag/dammv2/",
        ("meteora-dlmm-pro", _) => "https://app.meteora.ag/dlmm-pro/",
        ("pumpswap", _) => "https://swap.pump.fun/deposit?pool=",
        _ => return None,
    };
    Some(format!("{prefix}{address}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_pool_type_and_exact_contract_for_each_deposit_page() {
        let address = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
        for (dex, owner, prefix) in [
            (
                "raydium",
                None,
                "https://raydium.io/liquidity/increase/?mode=add&pool_id=",
            ),
            (
                "raydium-cpmm",
                None,
                "https://raydium.io/liquidity/increase/?mode=add&pool_id=",
            ),
            (
                "raydium-clmm",
                None,
                "https://raydium.io/clmm/create-position/?pool_id=",
            ),
            (
                "orca",
                Some(WHIRLPOOL_PROGRAM),
                "https://www.orca.so/pools/",
            ),
            (
                "meteora",
                Some(METEORA_PROGRAM),
                "https://app.meteora.ag/dlmm/",
            ),
            (
                "meteora",
                Some(METEORA_DAMM_V1),
                "https://app.meteora.ag/pools/",
            ),
            ("meteora-damm-v2", None, "https://app.meteora.ag/dammv2/"),
            ("meteora-dlmm-pro", None, "https://app.meteora.ag/dlmm-pro/"),
            ("pumpswap", None, "https://swap.pump.fun/deposit?pool="),
        ] {
            assert_eq!(
                liquidity_url(dex, address, owner),
                Some(format!("{prefix}{address}"))
            );
        }
    }

    #[test]
    fn omits_unknown_unverified_or_legacy_pools() {
        let legacy = "9EQMEzJdE2LDAY1hw1RytpufdwAXzatYfQ3M2UuT9b88";
        for dex in ["unknown", "orca", "meteora", "pump-fun"] {
            assert_eq!(liquidity_url(dex, legacy, None), None);
        }
        let whirlpool = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
        assert!(liquidity_url("orca", whirlpool, None).is_some());
        assert_eq!(liquidity_url("orca", whirlpool, Some("other")), None);
        assert_eq!(
            liquidity_url("raydium", "123456789abcdefghij123456789&pool_id=bad", None),
            None
        );
    }
}
