use std::time::Duration;

use axum::{
    Json, Router,
    extract::{Query, State},
    http::StatusCode,
    routing::get,
};
use moka::future::Cache;
use serde::{Deserialize, Serialize};

use crate::{CoinGecko, Pool, coingecko::Error, protocol_fees};

#[derive(Clone)]
struct SearchState {
    client: CoinGecko,
    protocol_client: Option<reqwest::Client>,
    pages: Cache<(String, u32), SearchPage>,
}

#[derive(Deserialize)]
struct SearchQuery {
    query: String,
    page: Option<u32>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchPage {
    pools: Vec<Pool>,
    next_page: Option<u32>,
}

pub(crate) fn routes(client: CoinGecko, protocol_client: Option<reqwest::Client>) -> Router {
    let state = SearchState {
        client,
        protocol_client,
        pages: Cache::builder()
            .max_capacity(256)
            .time_to_live(Duration::from_secs(90))
            .build(),
    };
    Router::new()
        .route("/pools/search", get(search))
        .with_state(state)
}

async fn search(
    State(state): State<SearchState>,
    Query(request): Query<SearchQuery>,
) -> Result<Json<SearchPage>, StatusCode> {
    let query = request
        .query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let page = request.page.unwrap_or(1);
    if query.is_empty() || query.chars().count() > 128 || page == 0 {
        return Err(StatusCode::BAD_REQUEST);
    }
    state
        .pages
        .try_get_with((query.clone(), page), async {
            let (mut pools, has_more) = state.client.search_solana_pools(&query, page).await?;
            if let Some(client) = &state.protocol_client {
                // Keep search available even if a protocol's supplementary feed is slow.
                let result = tokio::time::timeout(
                    Duration::from_secs(4),
                    protocol_fees::enrich(client, &mut pools),
                )
                .await;
                if result.is_err() {
                    tracing::warn!("timed out loading APR inputs for pool search");
                }
            }
            Ok(SearchPage {
                pools,
                next_page: if has_more { page.checked_add(1) } else { None },
            })
        })
        .await
        .map(Json)
        .map_err(|error| match *error {
            Error::Status(StatusCode::TOO_MANY_REQUESTS, _) => StatusCode::TOO_MANY_REQUESTS,
            _ => {
                tracing::warn!(%error, "could not search Solana pools");
                StatusCode::BAD_GATEWAY
            }
        })
}
