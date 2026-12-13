use rust_decimal::Decimal;
use serde::Serialize;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Basis {
    VolumeEstimate,
    ObservedRate,
    ObservedLpFees,
}

#[derive(Clone, Copy)]
pub(crate) enum LpFees {
    VolumeRate(Decimal),
    Meteora,
    Orca {
        fees: [Option<Decimal>; 3],
        as_of: u64,
    },
}

pub(crate) fn calculate(
    address: &str,
    dex: &str,
    reported_fee: Option<Decimal>,
    volume24h_usd: Option<Decimal>,
    liquidity_usd: Option<Decimal>,
) -> (Option<Decimal>, Option<Decimal>, Option<LpFees>) {
    // Fee configurations checked by pool address against Raydium's protocol data.
    let (swap_fee, lp_share) = match (dex, address) {
        (
            "raydium",
            "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2"
            | "6UmmUiYoBjSrhakAobJw8BvkmJtDVxaeBtbt7rxWo1mg"
            | "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx",
        ) => {
            let fixed_fee = Decimal::new(25, 2);
            if reported_fee.is_some_and(|fee| fee != fixed_fee) {
                return (reported_fee, None, None);
            }
            (fixed_fee, Decimal::new(88, 2))
        }
        ("raydium-clmm", "GtKKKs3yaPdHbQd2aZS4SfWhy8zQ988BJGnKNndLxYsN") => {
            let Some(fee) = reported_fee.filter(|fee| *fee == Decimal::new(25, 2)) else {
                return (reported_fee, None, None);
            };
            (fee, Decimal::new(84, 2))
        }
        _ => return (reported_fee, None, None),
    };
    let lp_rate = swap_fee * lp_share / Decimal::ONE_HUNDRED;
    let apr = for_volume(volume24h_usd, lp_rate, liquidity_usd);
    (Some(swap_fee), apr, Some(LpFees::VolumeRate(lp_rate)))
}

pub(crate) fn for_volume(
    volume24h_usd: Option<Decimal>,
    lp_rate: Decimal,
    liquidity_usd: Option<Decimal>,
) -> Option<Decimal> {
    let liquidity = liquidity_usd.filter(|value| *value > Decimal::ZERO)?;
    volume24h_usd?
        .checked_mul(lp_rate)?
        .checked_mul(Decimal::from(36_500))?
        .checked_div(liquidity)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_pool_specific_lp_shares_and_keeps_missing_inputs_distinct_from_zero() {
        let ammv4 = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
        let clmm = "GtKKKs3yaPdHbQd2aZS4SfWhy8zQ988BJGnKNndLxYsN";
        let fee = Some(Decimal::new(25, 2));
        let volume = Some(10_000.into());
        let liquidity = Some(100_000.into());
        let (swap_fee, apr, source) = calculate(ammv4, "raydium", None, volume, liquidity);
        assert_eq!(swap_fee, fee);
        assert_eq!(apr, Some(Decimal::new(803, 2)));
        assert!(matches!(source, Some(LpFees::VolumeRate(rate)) if rate == Decimal::new(22, 4)));
        assert_eq!(
            calculate(clmm, "raydium-clmm", fee, volume, liquidity).1,
            Some(Decimal::new(7665, 3))
        );
        assert_eq!(
            calculate(clmm, "raydium-clmm", None, volume, liquidity).1,
            None
        );
        assert_eq!(
            calculate(ammv4, "raydium", None, volume, Some(Decimal::ZERO)).1,
            None
        );
        assert_eq!(calculate(ammv4, "raydium", None, None, liquidity).1, None);
        assert_eq!(
            calculate(ammv4, "raydium", None, Some(Decimal::ZERO), liquidity).1,
            Some(Decimal::ZERO)
        );
        let (swap_fee, apr, source) = calculate("other", "raydium", fee, volume, liquidity);
        assert_eq!(swap_fee, fee);
        assert!(apr.is_none() && source.is_none());
    }
}
