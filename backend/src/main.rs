use std::{
    env,
    net::{Ipv4Addr, SocketAddr},
};

use axum::{
    extract::{Request, State},
    http::{HeaderValue, StatusCode, header::AUTHORIZATION},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use oris_backend::{CoinGecko, router};
use subtle::ConstantTimeEq;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    match dotenvy::dotenv() {
        Ok(_) => {}
        Err(dotenvy::Error::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("could not load the backend .env file".into()),
    }
    tracing_subscriber::fmt().init();
    let bind = match env::var("PORT") {
        Ok(port) => SocketAddr::from((Ipv4Addr::UNSPECIFIED, port.parse::<u16>()?)),
        Err(env::VarError::NotPresent) => SocketAddr::from((Ipv4Addr::LOCALHOST, 8080)),
        Err(error) => return Err(error.into()),
    };
    let mut authorization = match env::var("ORIS_API_TOKEN") {
        Ok(token) if !token.trim().is_empty() => Some(
            HeaderValue::from_str(&format!("Bearer {}", token.trim()))
                .map_err(|_| "invalid ORIS_API_TOKEN")?,
        ),
        Ok(_) | Err(env::VarError::NotPresent) => None,
        Err(error) => return Err(error.into()),
    };
    if !bind.ip().is_loopback() && authorization.is_none() {
        return Err("set ORIS_API_TOKEN before binding the market API to the network".into());
    }
    let client = CoinGecko::from_environment()?;
    let listener = tokio::net::TcpListener::bind(bind).await?;
    let mut api = router(client);
    if let Some(expected) = authorization.as_mut() {
        expected.set_sensitive(true);
        api = api.layer(middleware::from_fn_with_state(expected.clone(), authorize));
    }
    let api = api.route("/health", get(|| async { StatusCode::OK }));
    tracing::info!(address = %listener.local_addr()?, "Oris market API ready");
    axum::serve(listener, api)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}

async fn authorize(State(expected): State<HeaderValue>, request: Request, next: Next) -> Response {
    let authenticated = request
        .headers()
        .get(AUTHORIZATION)
        .is_some_and(|value| bool::from(value.as_bytes().ct_eq(expected.as_bytes())));
    if authenticated {
        next.run(request).await
    } else {
        StatusCode::UNAUTHORIZED.into_response()
    }
}
