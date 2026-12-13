use std::collections::{HashMap, HashSet};

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::coingecko::{MarketNumber, is_solana_address};

const SOL: &str = "So11111111111111111111111111111111111111112";
const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT: &str = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

pub(super) const DAY_SECONDS: u64 = 86_400;
pub(super) const PERIODS: [u64; 3] = [1, 7, 30];

#[derive(Deserialize)]
pub(super) struct WalletTrade {
    id: String,
    attributes: SwapLeg,
}

impl WalletTrade {
    pub(super) fn sender(&self) -> &str {
        &self.attributes.tx_from_address
    }

    pub(super) fn signature(&self) -> &str {
        &self.attributes.tx_hash
    }
}

#[derive(Deserialize)]
struct SwapLeg {
    block_number: u64,
    block_timestamp: String,
    tx_hash: String,
    tx_from_address: String,
    from_token_address: String,
    to_token_address: String,
    from_token_amount: Option<MarketNumber>,
    to_token_amount: Option<MarketNumber>,
    price_from_in_usd: Option<MarketNumber>,
    price_to_in_usd: Option<MarketNumber>,
    is_anomalous: bool,
}

struct Swap {
    timestamp: u64,
    mint: String,
    token_amount: Decimal,
    usd: Decimal,
    buy: bool,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub(super) struct Replay {
    pub pnl: Decimal,
    pub matched_sales: u32,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WindowStats {
    pub realized_pnl_usd: Decimal,
    pub winning_tokens: u64,
    pub sold_tokens: u64,
}

pub(super) struct WalletHistory {
    pub replays: [Replay; 3],
    pub stats: [WindowStats; 3],
}

#[derive(Default)]
struct Position {
    wallet_units: Decimal,
    copy_units: Decimal,
    copy_cost: Decimal,
}

pub(super) fn calculate(wire: Vec<WalletTrade>, address: &str, end: u64) -> Option<WalletHistory> {
    let swaps = wallet_swaps(wire, address);
    Some(WalletHistory {
        replays: [
            simulate(&swaps, end, PERIODS[0])?,
            simulate(&swaps, end, PERIODS[1])?,
            simulate(&swaps, end, PERIODS[2])?,
        ],
        stats: wallet_stats(&swaps, end)?,
    })
}

pub(super) fn sampled_profit(wire: Vec<WalletTrade>, address: &str, end: u64) -> Option<Decimal> {
    let realized = wallet_stats(&wallet_swaps(wire, address), end)?[0].realized_pnl_usd;
    (realized > Decimal::ZERO).then_some(realized)
}

fn wallet_swaps(wire: Vec<WalletTrade>, address: &str) -> Vec<Swap> {
    let mut seen = HashSet::new();
    let mut transactions: Vec<Vec<SwapLeg>> = Vec::new();
    let mut by_hash = HashMap::new();
    // The feed is newest-first. Preserve that order within a slot when reversing it.
    for trade in wire.into_iter().rev() {
        if !seen.insert(trade.id) {
            continue;
        }
        let key = (
            trade.attributes.block_number,
            trade.attributes.tx_hash.clone(),
        );
        let index = *by_hash.entry(key).or_insert_with(|| {
            transactions.push(Vec::new());
            transactions.len() - 1
        });
        transactions[index].push(trade.attributes);
    }
    transactions.sort_by_key(|legs| legs[0].block_number);
    transactions
        .into_iter()
        .filter_map(|legs| collapse(legs, address))
        .collect()
}

fn cash_mint<'a>(from: &'a str, to: &'a str) -> Option<&'a str> {
    let stable = |mint: &str| matches!(mint, USDC | USDT);
    match (stable(from), stable(to)) {
        (true, false) => Some(from),
        (false, true) => Some(to),
        (false, false) if from == SOL => Some(from),
        (false, false) if to == SOL => Some(to),
        _ => None,
    }
}

#[derive(Default)]
struct Flow {
    units: Decimal,
    sent: Decimal,
    received: Decimal,
    sent_usd: Decimal,
    received_usd: Decimal,
    unpriced_send: bool,
    unpriced_receive: bool,
}

fn collapse(legs: Vec<SwapLeg>, address: &str) -> Option<Swap> {
    let timestamp = OffsetDateTime::parse(&legs[0].block_timestamp, &Rfc3339)
        .ok()?
        .unix_timestamp();
    let mut flows: HashMap<String, Flow> = HashMap::new();
    for leg in legs {
        if leg.is_anomalous
            || leg.tx_from_address != address
            || !is_solana_address(&leg.from_token_address)
            || !is_solana_address(&leg.to_token_address)
        {
            return None;
        }
        let sent = leg.from_token_amount?.parse()?;
        let received = leg.to_token_amount?.parse()?;
        if sent <= Decimal::ZERO || received <= Decimal::ZERO {
            return None;
        }
        let from = flows.entry(leg.from_token_address).or_default();
        from.units = from.units.checked_sub(sent)?;
        from.sent = from.sent.checked_add(sent)?;
        if let Some(price) = leg
            .price_from_in_usd
            .and_then(MarketNumber::parse)
            .filter(|p| *p > Decimal::ZERO)
        {
            from.sent_usd = from.sent_usd.checked_add(sent.checked_mul(price)?)?;
        } else {
            from.unpriced_send = true;
        }
        let to = flows.entry(leg.to_token_address).or_default();
        to.units = to.units.checked_add(received)?;
        to.received = to.received.checked_add(received)?;
        if let Some(price) = leg
            .price_to_in_usd
            .and_then(MarketNumber::parse)
            .filter(|p| *p > Decimal::ZERO)
        {
            to.received_usd = to.received_usd.checked_add(received.checked_mul(price)?)?;
        } else {
            to.unpriced_receive = true;
        }
    }
    let mut nonzero = flows.into_iter().filter(|(_, flow)| !flow.units.is_zero());
    let first = nonzero.next()?;
    let second = nonzero.next()?;
    if nonzero.next().is_some()
        || first.1.units.is_sign_negative() == second.1.units.is_sign_negative()
    {
        return None;
    }
    let (from, to) = if first.1.units.is_sign_negative() {
        (first, second)
    } else {
        (second, first)
    };
    let buy = cash_mint(&from.0, &to.0)? == from.0;
    if (buy && from.1.unpriced_send) || (!buy && to.1.unpriced_receive) {
        return None;
    }
    let (usd, token_amount, mint) = if buy {
        (
            from.1
                .sent_usd
                .checked_div(from.1.sent)?
                .checked_mul(-from.1.units)?,
            to.1.units,
            to.0,
        )
    } else {
        (
            to.1.received_usd
                .checked_div(to.1.received)?
                .checked_mul(to.1.units)?,
            -from.1.units,
            from.0,
        )
    };
    (usd > Decimal::ZERO).then_some(Swap {
        timestamp: timestamp.try_into().ok()?,
        mint,
        token_amount,
        usd,
        buy,
    })
}

fn simulate(swaps: &[Swap], end: u64, days: u64) -> Option<Replay> {
    let start = end.checked_sub(days * DAY_SECONDS)?;
    let mut positions: HashMap<&str, Position> = HashMap::new();
    let mut cash = Decimal::ONE;
    let mut replay = Replay::default();
    for swap in swaps
        .iter()
        .filter(|swap| (start..end).contains(&swap.timestamp))
    {
        let position = positions.entry(&swap.mint).or_default();
        if swap.buy {
            let spend = cash.checked_div(Decimal::TEN)?;
            let units = spend
                .checked_div(swap.usd)?
                .checked_mul(swap.token_amount)?;
            cash -= spend;
            position.wallet_units = position.wallet_units.checked_add(swap.token_amount)?;
            position.copy_units = position.copy_units.checked_add(units)?;
            position.copy_cost += spend;
        } else if position.wallet_units > Decimal::ZERO && position.copy_units > Decimal::ZERO {
            let matched = swap.token_amount.min(position.wallet_units);
            let fraction = matched.checked_div(position.wallet_units)?;
            let units = position.copy_units.checked_mul(fraction)?;
            let cost = position.copy_cost.checked_mul(fraction)?;
            let proceeds = units
                .checked_div(swap.token_amount)?
                .checked_mul(swap.usd)?;
            position.wallet_units -= matched;
            position.copy_units -= units;
            position.copy_cost -= cost;
            cash = cash.checked_add(proceeds)?;
            replay.pnl = replay.pnl.checked_add(proceeds.checked_sub(cost)?)?;
            replay.matched_sales += 1;
        }
    }
    Some(replay)
}

#[derive(Default)]
struct TokenHistory {
    units: Decimal,
    cost: Decimal,
    realized: [Option<Decimal>; 3],
}

fn wallet_stats(swaps: &[Swap], end: u64) -> Option<[WindowStats; 3]> {
    let starts = PERIODS.map(|days| end.saturating_sub(days * DAY_SECONDS));
    let mut tokens = HashMap::<&str, TokenHistory>::new();
    for swap in swaps
        .iter()
        .filter(|swap| (starts[2]..end).contains(&swap.timestamp))
    {
        let token = tokens.entry(&swap.mint).or_default();
        if swap.buy {
            token.units = token.units.checked_add(swap.token_amount)?;
            token.cost = token.cost.checked_add(swap.usd)?;
        } else if token.units > Decimal::ZERO {
            let matched = swap.token_amount.min(token.units);
            let cost = token.cost.checked_mul(matched.checked_div(token.units)?)?;
            let proceeds = swap
                .usd
                .checked_mul(matched.checked_div(swap.token_amount)?)?;
            let pnl = proceeds.checked_sub(cost)?;
            token.units -= matched;
            token.cost -= cost;
            for (realized, start) in token.realized.iter_mut().zip(starts) {
                if swap.timestamp >= start {
                    *realized = Some(realized.unwrap_or_default().checked_add(pnl)?);
                }
            }
        }
    }

    let mut stats = [WindowStats::default(); 3];
    for token in tokens.values() {
        for (window, pnl) in stats.iter_mut().zip(token.realized) {
            if let Some(pnl) = pnl {
                window.realized_pnl_usd = window.realized_pnl_usd.checked_add(pnl)?;
                window.sold_tokens += 1;
                window.winning_tokens += u64::from(pnl > Decimal::ZERO);
            }
        }
    }
    Some(stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_profit_from_sales_in_each_window_with_prior_buys_as_cost_basis() {
        let end = 31 * DAY_SECONDS;
        let swap = |mint: &str, age, buy, amount: u64, usd: u64| Swap {
            timestamp: end - age,
            mint: mint.to_owned(),
            token_amount: amount.into(),
            usd: usd.into(),
            buy,
        };
        let swaps = [
            swap("old", 15 * DAY_SECONDS, true, 10, 100),
            swap("old", 10 * DAY_SECONDS, false, 4, 80),
            swap("new", 2 * DAY_SECONDS, true, 5, 50),
            swap("new", DAY_SECONDS, false, 5, 40),
            swap("old", 60, false, 10, 150),
            swap("unmatched", 30, false, 20, 80),
            swap("open", 30, true, 10, 40),
            swap("open", 0, false, 10, 70),
        ];
        let stats = wallet_stats(&swaps, end).unwrap();
        assert_eq!(
            stats.map(|window| window.realized_pnl_usd),
            [20.into(), 20.into(), 60.into()]
        );
        assert_eq!(stats.map(|window| window.winning_tokens), [1, 1, 1]);
        assert_eq!(stats.map(|window| window.sold_tokens), [2, 2, 2]);
    }

    #[test]
    fn realizes_proportional_sales_only_against_copied_buys_in_the_window() {
        let end = 31 * DAY_SECONDS;
        let mint = "asset";
        let swap = |timestamp, buy, tokens: u64, usd: u64| Swap {
            timestamp,
            mint: mint.to_owned(),
            token_amount: tokens.into(),
            usd: usd.into(),
            buy,
        };
        let swaps = [
            swap(end - 2 * DAY_SECONDS, true, 10, 100),
            swap(end - 60, false, 5, 75),
        ];
        let day = simulate(&swaps, end, 1).unwrap();
        assert_eq!((day.pnl, day.matched_sales), (Decimal::ZERO, 0));
        let week = simulate(&swaps, end, 7).unwrap();
        assert_eq!((week.pnl, week.matched_sales), (Decimal::new(25, 3), 1));

        let swaps = [swap(end - 90, true, 10, 100), swap(end - 60, false, 10, 50)];
        let loss = simulate(&swaps, end, 1).unwrap();
        assert_eq!((loss.pnl, loss.matched_sales), (Decimal::new(-5, 2), 1));
    }
}
