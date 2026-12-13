use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Router,
    extract::State,
    http::{HeaderValue, StatusCode},
    response::{
        IntoResponse,
        sse::{Event, KeepAlive, Sse},
    },
    routing::get,
};
use futures_util::{SinkExt, StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::{
    sync::{Notify, watch},
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

use super::{BTC_POOLS, Point};

const STREAM_URL: &str = "wss://stream.coingecko.com/v1";
const SWAP_HISTORY: usize = 1024;
const MAX_SWAP_AGE_MS: u64 = 120_000;

#[derive(Clone, Copy, Default, Serialize)]
pub(super) struct Feed {
    connected: bool,
    spot: Option<Point>,
}

pub(super) struct TradeStream {
    updates: watch::Sender<Feed>,
    requested: Notify,
    recent: Mutex<VecDeque<(usize, Point)>>,
}

impl TradeStream {
    pub(super) fn subscribe(&self) -> watch::Receiver<Feed> {
        let receiver = self.updates.subscribe();
        self.requested.notify_one();
        receiver
    }

    pub(super) fn swaps_before(&self, time: u64) -> [Option<Point>; 3] {
        let mut prices: [Option<Point>; 3] = [None; 3];
        if let Ok(recent) = self.recent.lock() {
            for &(pool, point) in recent.iter().rev() {
                if point.time < time
                    && time - point.time <= MAX_SWAP_AGE_MS
                    && prices[pool].is_none_or(|p| point.time > p.time)
                {
                    prices[pool] = Some(point);
                }
            }
        }
        prices
    }

    fn record(&self, pool: usize, point: Point) {
        let Ok(mut recent) = self.recent.lock() else {
            return;
        };
        while recent.len() >= SWAP_HISTORY
            || recent
                .front()
                .is_some_and(|(_, old)| point.time.saturating_sub(old.time) > MAX_SWAP_AGE_MS)
        {
            recent.pop_front();
        }
        recent.push_back((pool, point));
    }
}

pub(super) fn routes(key: Option<HeaderValue>) -> (Router, Arc<TradeStream>) {
    let (updates, _) = watch::channel(Feed::default());
    let state = Arc::new(TradeStream {
        updates,
        requested: Notify::new(),
        recent: Mutex::new(VecDeque::new()),
    });
    let router = if let Some(key) = key {
        tokio::spawn(keep_streaming(state.clone(), key));
        Router::new()
            .route("/forecast/trades", get(trades))
            .with_state(state.clone())
    } else {
        Router::new().route(
            "/forecast/trades",
            get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        )
    };
    (router, state)
}

async fn trades(State(state): State<Arc<TradeStream>>) -> impl IntoResponse {
    let mut receiver = state.subscribe();
    let initial = *receiver.borrow_and_update();
    let stream = stream::once(async move { Event::default().json_data(initial) }).chain(
        stream::unfold(receiver, |mut receiver| async move {
            receiver.changed().await.ok()?;
            let latest = *receiver.borrow_and_update();
            Some((Event::default().json_data(latest), receiver))
        }),
    );
    Sse::new(stream).keep_alive(KeepAlive::default())
}

async fn keep_streaming(state: Arc<TradeStream>, key: HeaderValue) {
    let mut retry = Duration::from_secs(1);
    loop {
        while state.updates.receiver_count() == 0 {
            state.requested.notified().await;
        }

        // The forecast publisher and trade-stream consumers share a single upstream connection.
        let updates = &state.updates;
        let ended = tokio::select! {
            () = updates.closed() => false,
            () = receive(&state, &key) => true,
        };
        if updates.borrow().connected || !ended {
            retry = Duration::from_secs(1);
        }
        updates.send_modify(|feed| feed.connected = false);
        if ended {
            tokio::select! {
                () = updates.closed() => {},
                () = sleep(retry) => retry = (retry * 2).min(Duration::from_secs(30)),
            }
        }
    }
}

#[derive(Deserialize)]
struct TradeMessage {
    c: Option<String>,
    n: Option<String>,
    pa: Option<String>,
    pu: Option<f64>,
    t: Option<u64>,
    code: Option<u64>,
    #[serde(rename = "type")]
    kind: Option<String>,
}

impl TradeMessage {
    fn point(&self) -> Option<(usize, Point)> {
        if self.c.as_deref() != Some("G2") || self.n.as_deref() != Some("solana") {
            return None;
        }
        let address = self.pa.as_deref()?;
        let pool = BTC_POOLS.iter().position(|&p| p == address)?;
        let time = self.t?;
        let price = self.pu?;
        (price.is_finite()
            && price > 0.0
            && time > 0
            && time <= crate::now().saturating_add(2) * 1_000)
            .then_some((pool, Point { time, price }))
    }
}

async fn receive(state: &TradeStream, key: &HeaderValue) {
    let updates = &state.updates;
    let Ok(mut request) = STREAM_URL.into_client_request() else {
        return;
    };
    request
        .headers_mut()
        .insert("x-cg-pro-api-key", key.clone());
    let Ok(Ok((mut socket, _))) = timeout(Duration::from_secs(10), connect_async(request)).await
    else {
        return;
    };
    let identifier = json!({"channel": "OnchainTrade"}).to_string();
    let subscribe = json!({"command": "subscribe", "identifier": &identifier}).to_string();
    if socket.send(Message::Text(subscribe.into())).await.is_err() {
        return;
    }
    let pools: Vec<_> = BTC_POOLS
        .iter()
        .map(|pool| format!("solana:{pool}"))
        .collect();
    let set_pools = json!({
        "command": "message",
        "identifier": &identifier,
        "data": json!({"network_id:pool_addresses": pools, "action": "set_pools"}).to_string(),
    })
    .to_string();

    while let Ok(Some(Ok(message))) = timeout(Duration::from_secs(25), socket.next()).await {
        match message {
            Message::Text(text) => {
                let Ok(message) = serde_json::from_str::<TradeMessage>(&text) else {
                    continue;
                };
                if message.kind.as_deref() == Some("confirm_subscription") {
                    if socket
                        .send(Message::Text(set_pools.clone().into()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                } else if message.code == Some(2000) {
                    updates.send_if_modified(|feed| {
                        let changed = !feed.connected;
                        feed.connected = true;
                        changed
                    });
                } else if let Some((pool, new)) = message.point() {
                    state.record(pool, new);
                    updates.send_if_modified(|feed| {
                        if feed.spot.is_some_and(|current| {
                            current.time > new.time
                                || (current.time == new.time && current.price == new.price)
                        }) {
                            return false;
                        }
                        *feed = Feed {
                            connected: true,
                            spot: Some(new),
                        };
                        true
                    });
                }
            }
            Message::Ping(_) => {
                if socket.flush().await.is_err() {
                    return;
                }
            }
            Message::Close(_) => return,
            _ => {}
        }
    }
}
