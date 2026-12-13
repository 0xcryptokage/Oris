use std::{
    collections::{HashMap, HashSet},
    fmt,
    time::{Duration, SystemTime},
};

use reqwest::{
    Client, StatusCode,
    header::{ACCEPT, HeaderMap, HeaderValue, RETRY_AFTER},
};
use rust_decimal::{Decimal, prelude::FromPrimitive};
use serde::{Deserialize, de::IgnoredAny};

use crate::{Pool, SolQuote, Source, Token, fee_apr, now, pool_links};

const PRO_API: &str = "https://pro-api.coingecko.com/api/v3";
const PRO_POOLS_API: &str = "https://pro-api.coingecko.com/api/v3/onchain";
const PUBLIC_POOLS_API: &str = "https://api.geckoterminal.com/api/v2";
const PUBLIC_PRICE_API: &str = "https://api.coingecko.com/api/v3";
const SOLANA_POOLS: &str = "/networks/solana/pools";
const POOL_INCLUDES: &str = "base_token,quote_token,dex";

#[derive(Clone)]
pub struct CoinGecko {
    client: Client,
    source: Source,
    stream_key: Option<HeaderValue>,
}

impl CoinGecko {
    pub fn from_environment() -> Result<Self, Box<dyn std::error::Error>> {
        let key = std::env::var("COINGECKO_API_KEY").unwrap_or_default();
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        let (source, stream_key) = if key.trim().is_empty() {
            (Source::GeckoTerminal, None)
        } else {
            let mut value = HeaderValue::from_str(key.trim())
                .map_err(|_| "invalid CoinGecko API key format")?;
            value.set_sensitive(true);
            headers.insert("x-cg-pro-api-key", value.clone());
            (Source::CoinGecko, Some(value))
        };
        let client = Client::builder()
            .user_agent(concat!("Oris/", env!("CARGO_PKG_VERSION")))
            .default_headers(headers)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(12))
            .build()?;
        Ok(Self {
            client,
            source,
            stream_key,
        })
    }

    pub fn source(&self) -> Source {
        self.source
    }

    pub(crate) fn stream_key(&self) -> Option<HeaderValue> {
        self.stream_key.clone()
    }

    pub(crate) async fn pro_onchain<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        params: &[(&str, &str)],
    ) -> Result<T, Error> {
        self.pro(&format!("/onchain{path}"), params).await
    }

    pub(crate) async fn pro<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        params: &[(&str, &str)],
    ) -> Result<T, Error> {
        self.get(&format!("{PRO_API}{path}"), params).await
    }

    fn pools_api(&self) -> &'static str {
        match self.source {
            Source::CoinGecko => PRO_POOLS_API,
            Source::GeckoTerminal => PUBLIC_POOLS_API,
        }
    }

    pub(crate) async fn pools(&self, addresses: &[&str]) -> Result<Vec<Pool>, Error> {
        let url = format!(
            "{}{SOLANA_POOLS}/multi/{}",
            self.pools_api(),
            addresses.join(",")
        );
        let response: PoolResponse = self.get(&url, &[("include", POOL_INCLUDES)]).await?;
        let allowed: HashSet<_> = addresses.iter().copied().collect();
        let pools = response.normalize(|pool| {
            pool.is_solana_pool() && allowed.contains(pool.attributes.address.as_str())
        });
        if pools.is_empty() {
            return Err(Error::Empty);
        }
        Ok(pools)
    }

    pub(crate) async fn search_solana_pools(
        &self,
        query: &str,
        page: u32,
    ) -> Result<(Vec<Pool>, bool), Error> {
        let address_query = is_solana_address(query);
        if page == 1 && address_query {
            match self.pools(&[query]).await {
                Ok(pools) => return Ok((pools, false)),
                Err(
                    Error::Empty
                    | Error::Status(StatusCode::NOT_FOUND | StatusCode::BAD_REQUEST, _),
                ) => {}
                Err(error) => return Err(error),
            }
        }
        let response: PoolResponse = self
            .get(
                &format!("{}/search/pools", self.pools_api()),
                &[
                    ("query", query),
                    ("network", "solana"),
                    ("include", POOL_INCLUDES),
                    ("page", &page.to_string()),
                ],
            )
            .await?;
        let has_more = response.data.len() >= 20;
        let pools = response.normalize(|pool| {
            pool.is_solana_pool() && (!address_query || pool.matches_address(query))
        });
        Ok((pools, has_more))
    }

    pub(crate) async fn sol_quote(&self) -> Result<SolQuote, Error> {
        let base = match self.source {
            Source::CoinGecko => PRO_API,
            Source::GeckoTerminal => PUBLIC_PRICE_API,
        };
        let url = format!("{base}/simple/price");
        let price: PriceResponse = self
            .get(
                &url,
                &[
                    ("ids", "solana"),
                    ("vs_currencies", "usd"),
                    ("include_last_updated_at", "true"),
                ],
            )
            .await?;
        let usd = price
            .solana
            .usd
            .and_then(|price| price.parse())
            .filter(|price| *price > Decimal::ZERO)
            .ok_or(Error::Empty)?;
        Ok(SolQuote {
            usd,
            observed_at: price.solana.last_updated_at.filter(|time| *time > 0),
            fetched_at: now(),
        })
    }

    pub(crate) async fn active_pool_page(
        &self,
        page: usize,
        min_volume_usd: u64,
        min_reserve_usd: u64,
    ) -> Result<ActivePoolPage, Error> {
        let response: PoolResponse = self
            .get(
                &format!("{PRO_API}/onchain/pools/megafilter"),
                &[
                    ("networks", "solana"),
                    ("sort", "h24_volume_usd_desc"),
                    ("h24_volume_usd_min", &min_volume_usd.to_string()),
                    ("reserve_in_usd_min", &min_reserve_usd.to_string()),
                    ("page", &page.to_string()),
                ],
            )
            .await?;
        let row_count = response.data.len();
        let addresses = response
            .data
            .into_iter()
            .filter(|pool| pool.is_solana_pool())
            .map(|pool| pool.attributes.address)
            .collect();
        Ok(ActivePoolPage {
            row_count,
            addresses,
        })
    }

    pub(crate) async fn pool_reserves(
        &self,
        addresses: &[String],
    ) -> Result<Vec<PoolReserves>, Error> {
        let url = format!(
            "{PRO_API}/onchain{SOLANA_POOLS}/multi/{}",
            addresses.join(",")
        );
        let response: PoolResponse = self.get(&url, &[("include_composition", "true")]).await?;
        let allowed: HashSet<_> = addresses.iter().map(String::as_str).collect();
        Ok(response
            .data
            .into_iter()
            .filter(|pool| {
                pool.is_solana_pool() && allowed.contains(pool.attributes.address.as_str())
            })
            .map(|pool| {
                let attrs = pool.attributes;
                PoolReserves {
                    address: attrs.address,
                    base: ReserveSide::new(
                        pool.relationships.base_token,
                        attrs.base_token_balance,
                        attrs.base_token_liquidity_usd,
                    ),
                    quote: ReserveSide::new(
                        pool.relationships.quote_token,
                        attrs.quote_token_balance,
                        attrs.quote_token_liquidity_usd,
                    ),
                    volume24h_usd: attrs
                        .volume_usd
                        .and_then(|day| day.h24)
                        .and_then(MarketNumber::parse),
                }
            })
            .collect())
    }

    pub(crate) async fn solana_market_prices(
        &self,
        mints: &[String],
    ) -> Result<HashMap<String, Decimal>, Error> {
        let response: HashMap<String, TokenMarketPrice> = self
            .get(
                &format!("{PRO_API}/simple/token_price/solana"),
                &[
                    ("contract_addresses", &mints.join(",")),
                    ("vs_currencies", "usd"),
                    ("include_last_updated_at", "true"),
                ],
            )
            .await?;
        let fetched_at = now();
        Ok(response
            .into_iter()
            .filter_map(|(mint, price)| {
                let updated_at = price.last_updated_at?;
                let usd = price.usd?.parse()?;
                (updated_at > 0
                    && updated_at <= fetched_at
                    && fetched_at - updated_at <= 3600
                    && usd > Decimal::ZERO)
                    .then_some((mint, usd))
            })
            .collect())
    }

    pub(crate) async fn hourly_pool_volume(
        &self,
        address: &str,
        end: u64,
        hours: u64,
    ) -> Result<Vec<(u64, Decimal)>, Error> {
        let url = format!("{PRO_API}/onchain{SOLANA_POOLS}/{address}/ohlcv/hour");
        let response: VolumeResponse = self
            .get(
                &url,
                &[
                    ("before_timestamp", &(end - 1).to_string()),
                    ("limit", &hours.to_string()),
                    ("aggregate", "1"),
                    ("currency", "usd"),
                    ("include_empty_intervals", "true"),
                ],
            )
            .await?;
        Ok(response
            .data
            .attributes
            .ohlcv_list
            .into_iter()
            .filter_map(|(time, _, _, _, _, volume)| Some((time, volume.parse()?)))
            .collect())
    }

    async fn get<T: serde::de::DeserializeOwned>(
        &self,
        url: &str,
        params: &[(&str, &str)],
    ) -> Result<T, Error> {
        let response = self
            .client
            .get(url)
            .query(params)
            .send()
            .await
            .map_err(|_| Error::Request)?;
        if !response.status().is_success() {
            let retry_after = response
                .headers()
                .get(RETRY_AFTER)
                .and_then(|header| header.to_str().ok())
                .and_then(parse_retry_after);
            return Err(Error::Status(response.status(), retry_after));
        }
        response.json().await.map_err(|_| Error::Payload)
    }
}

#[derive(Debug)]
pub(crate) enum Error {
    Request,
    Status(StatusCode, Option<Duration>),
    Payload,
    Empty,
}

impl Error {
    pub(crate) fn is_transient(&self) -> bool {
        matches!(self, Self::Request)
            || matches!(self, Self::Status(status, _) if status.is_server_error())
    }

    pub(crate) fn retry_after(&self) -> Option<Duration> {
        match self {
            Self::Status(_, delay) => *delay,
            _ => None,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Request => write!(f, "upstream connection failed"),
            Self::Status(status, _) => write!(f, "upstream returned {status}"),
            Self::Payload => write!(f, "upstream response could not be decoded"),
            Self::Empty => write!(f, "upstream returned no usable records"),
        }
    }
}

fn parse_retry_after(value: &str) -> Option<Duration> {
    value
        .parse::<u64>()
        .ok()
        .map(Duration::from_secs)
        .or_else(|| {
            httpdate::parse_http_date(value)
                .ok()?
                .duration_since(SystemTime::now())
                .ok()
        })
}

#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub(crate) enum MarketNumber {
    Text(String),
    Number(f64),
}

impl MarketNumber {
    pub(crate) fn parse(self) -> Option<Decimal> {
        self.parse_signed().filter(|value| *value >= Decimal::ZERO)
    }

    pub(crate) fn parse_signed(self) -> Option<Decimal> {
        let value = match self {
            Self::Text(value) => value.parse::<Decimal>().ok(),
            Self::Number(value) => Decimal::from_f64(value),
        }?;
        // The reporting limits reject malformed magnitudes well above the USD value of any pool.
        (value.abs() <= Decimal::from(1_000_000_000_000_000_u64)).then_some(value)
    }
}

#[derive(Deserialize)]
struct PriceResponse {
    solana: Price,
}

#[derive(Deserialize)]
struct VolumeResponse {
    data: VolumeData,
}

#[derive(Deserialize)]
struct VolumeData {
    attributes: VolumeAttributes,
}

#[derive(Deserialize)]
struct VolumeAttributes {
    ohlcv_list: Vec<(
        u64,
        IgnoredAny,
        IgnoredAny,
        IgnoredAny,
        IgnoredAny,
        MarketNumber,
    )>,
}

#[derive(Deserialize)]
struct Price {
    usd: Option<MarketNumber>,
    last_updated_at: Option<u64>,
}

#[derive(Deserialize)]
struct TokenMarketPrice {
    usd: Option<MarketNumber>,
    last_updated_at: Option<u64>,
}

#[derive(Deserialize)]
struct PoolResponse {
    data: Vec<PoolResource>,
    #[serde(default)]
    included: Vec<Included>,
}

#[derive(Deserialize)]
struct PoolResource {
    id: Option<String>,
    attributes: PoolAttributes,
    relationships: Relationships,
}

#[derive(Deserialize)]
struct PoolAttributes {
    address: String,
    reserve_in_usd: Option<MarketNumber>,
    pool_fee_percentage: Option<MarketNumber>,
    volume_usd: Option<Day<MarketNumber>>,
    transactions: Option<Day<Transactions>>,
    base_token_balance: Option<MarketNumber>,
    quote_token_balance: Option<MarketNumber>,
    base_token_liquidity_usd: Option<MarketNumber>,
    quote_token_liquidity_usd: Option<MarketNumber>,
}

impl PoolResource {
    fn is_solana_pool(&self) -> bool {
        let address = self.attributes.address.as_str();
        self.id.as_deref().and_then(|id| id.strip_prefix("solana_")) == Some(address)
            && is_solana_address(address)
    }

    fn matches_address(&self, address: &str) -> bool {
        self.attributes.address == address
            || [
                &self.relationships.base_token,
                &self.relationships.quote_token,
            ]
            .iter()
            .any(|token| token.data.id.strip_prefix("solana_") == Some(address))
    }
}

pub(crate) fn is_solana_address(address: &str) -> bool {
    (32..=44).contains(&address.len())
        && address.bytes().all(|byte| matches!(byte, b'1'..=b'9' | b'A'..=b'H' | b'J'..=b'N' | b'P'..=b'Z' | b'a'..=b'k' | b'm'..=b'z'))
}

pub(crate) struct ActivePoolPage {
    pub row_count: usize,
    pub addresses: Vec<String>,
}

pub(crate) struct PoolReserves {
    pub address: String,
    pub base: ReserveSide,
    pub quote: ReserveSide,
    pub volume24h_usd: Option<Decimal>,
}

pub(crate) struct ReserveSide {
    pub mint: Option<String>,
    pub balance: Option<Decimal>,
    pub usd: Option<Decimal>,
}

impl ReserveSide {
    fn new(token: Relationship, balance: Option<MarketNumber>, usd: Option<MarketNumber>) -> Self {
        Self {
            mint: token
                .data
                .id
                .strip_prefix("solana_")
                .filter(|address| is_solana_address(address))
                .map(str::to_owned),
            balance: balance.and_then(MarketNumber::parse),
            usd: usd.and_then(MarketNumber::parse),
        }
    }
}

#[derive(Deserialize)]
struct Day<T> {
    h24: Option<T>,
}

#[derive(Default, Deserialize)]
struct Transactions {
    buys: Option<u64>,
    sells: Option<u64>,
    unique_traders: Option<u64>,
}

#[derive(Deserialize)]
struct Relationships {
    base_token: Relationship,
    quote_token: Relationship,
    dex: Relationship,
}

#[derive(Deserialize)]
struct Relationship {
    data: ResourceId,
}

#[derive(Deserialize)]
struct ResourceId {
    id: String,
}

#[derive(Deserialize)]
struct Included {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    attributes: Metadata,
}

#[derive(Deserialize)]
struct Metadata {
    name: Option<String>,
    symbol: Option<String>,
    image_url: Option<String>,
}

impl PoolResponse {
    fn normalize(self, include_pool: impl Fn(&PoolResource) -> bool) -> Vec<Pool> {
        let included: HashMap<_, _> = self
            .included
            .into_iter()
            .map(|record| ((record.kind, record.id), record.attributes))
            .collect();
        let mut seen = HashSet::new();
        self.data
            .into_iter()
            .filter(include_pool)
            .filter_map(|item| {
                let attrs = item.attributes;
                if !seen.insert(attrs.address.clone()) {
                    return None;
                }
                let rel = item.relationships;
                let dex_id = rel.dex.data.id;
                let dex = match dex_id.as_str() {
                    "raydium" | "raydium-clmm" | "raydium-cpmm" => "Raydium".to_owned(),
                    _ => included
                        .get(&("dex".to_owned(), dex_id.clone()))
                        .and_then(|meta| meta.name.clone())
                        .unwrap_or_else(|| dex_id.clone()),
                };
                let token = |id: String| -> Option<Token> {
                    let mint = id.strip_prefix("solana_")?.to_owned();
                    let metadata = included.get(&("token".to_owned(), id));
                    let symbol = metadata.and_then(|meta| meta.symbol.clone());
                    let image_url = metadata
                        .and_then(|meta| meta.image_url.as_deref())
                        .and_then(approved_token_image);
                    Some(Token {
                        mint,
                        symbol,
                        image_url,
                    })
                };
                let base = token(rel.base_token.data.id)?;
                let quote = token(rel.quote_token.data.id)?;
                let activity = attrs.transactions.and_then(|tx| tx.h24).unwrap_or_default();
                let reported_fee = attrs
                    .pool_fee_percentage
                    .and_then(MarketNumber::parse)
                    .filter(|fee| *fee <= Decimal::ONE_HUNDRED);
                let liquidity_usd = attrs.reserve_in_usd.and_then(MarketNumber::parse);
                let volume24h_usd = attrs
                    .volume_usd
                    .and_then(|day| day.h24)
                    .and_then(MarketNumber::parse);
                let (swap_fee_percent, fee_apr_percent, lp_fees) = fee_apr::calculate(
                    &attrs.address,
                    &dex_id,
                    reported_fee,
                    volume24h_usd,
                    liquidity_usd,
                );
                Some(Pool {
                    liquidity_url: pool_links::liquidity_url(&dex_id, &attrs.address, None),
                    address: attrs.address,
                    dex,
                    dex_id,
                    base,
                    quote,
                    liquidity_usd,
                    volume24h_usd,
                    swap_fee_percent,
                    lp_fee_rate_percent: match lp_fees {
                        Some(fee_apr::LpFees::VolumeRate(rate)) => {
                            Some(rate * Decimal::ONE_HUNDRED)
                        }
                        _ => None,
                    },
                    fee_apr_percent,
                    fee_apr_basis: fee_apr_percent.map(|_| fee_apr::Basis::VolumeEstimate),
                    lp_fees,
                    buys24h: activity.buys,
                    sells24h: activity.sells,
                    unique_traders24h: activity.unique_traders,
                })
            })
            .collect()
    }
}

fn approved_token_image(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw).ok()?;
    (url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && matches!(
            url.host_str(),
            Some("coin-images.coingecko.com" | "assets.geckoterminal.com")
        ))
    .then(|| url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_documented_market_fields_and_preserves_missing_metrics() {
        let listing = r#"{
          "data":[{"attributes":{"address":"pool","reserve_in_usd":"128.25",
              "pool_fee_percentage":null,"volume_usd":{"h24":0},
              "transactions":{"h24":{"buys":17,"sells":0,"buyers":5,"sellers":5,"unique_traders":6}}},
              "relationships":{"base_token":{"data":{"id":"solana_X"}},
                "quote_token":{"data":{"id":"solana_Y"}},"dex":{"data":{"id":"orca"}}}}],
          "included":[{"id":"orca","type":"dex","attributes":{"name":"Orca"}},
            {"id":"solana_X","type":"token","attributes":{"symbol":"SOL"}}]
        }"#;
        let response: PoolResponse = serde_json::from_str(listing).unwrap();
        let pools = response.normalize(|item| item.attributes.address == "pool");
        let pool = &pools[0];
        assert_eq!(pool.liquidity_usd, Some(Decimal::new(12825, 2)));
        assert_eq!(pool.volume24h_usd, Some(Decimal::ZERO));
        assert_eq!(pool.swap_fee_percent, None);
        assert_eq!(pool.unique_traders24h, Some(6));
        assert_eq!(pool.quote.symbol, None);
        assert_eq!(pool.base.mint, "X");
        assert_eq!(pool.dex, "Orca");
    }
}
