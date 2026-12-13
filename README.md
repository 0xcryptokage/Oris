# Oris

Oris is a read-only market dashboard built for Long Tail. Compare a five-minute BTC projection with live prices, explore Solana liquidity pools, and see how much a hypothetical liquidity position or copy trade would have earned.

## Run locally

Use Node.js 24 with Corepack and a stable Rust toolchain. For the live features, use a CoinGecko Pro key with access to the on-chain pool, OHLCV and wallet endpoints. Oris was tested with an Analyst key.

Copy the backend environment example on first setup.

```sh
cd backend
cp -n .env.example .env
```

Set `COINGECKO_API_KEY` in `backend/.env`, then start the Rust API from `backend`. The key stays on the server.

```sh
cargo run --locked
```

Start the frontend in a second terminal from the project root.

```sh
cd frontend
corepack pnpm install --frozen-lockfile
corepack pnpm dev
```

Open [Oris](http://localhost:3000), [Pools](http://localhost:3000/explore) or [Traders](http://localhost:3000/traders). The frontend uses `http://127.0.0.1:8080` for the Rust API by default. Set the server-only `ORIS_API_URL` if the API is at a different address. Use `corepack pnpm build` and `corepack pnpm start` for the production frontend.

## Deploy on Railway and Vercel

Generate one shared API token with `openssl rand -hex 32`. Add the same value as `ORIS_API_TOKEN` to both services' environment variables.

1. In Railway, create a Rust service with `/backend` as its root directory. Use the default Railpack builder and set `RAILPACK_RUST_VERSION` to `1.100.1`, `RAILPACK_BUILD_APT_PACKAGES` to `... cmake`, `COINGECKO_API_KEY` to the existing Pro key, and `ORIS_API_TOKEN` to the shared token. The API listens on Railway's `PORT`. Set the health check path to `/health` and generate a Railway HTTPS domain. Attach a volume at `/app/data` to retain the leaderboard, liquidity snapshots, and current locked forecast across redeploys. [Railpack Rust](https://railpack.com/languages/rust) · [Railpack build packages](https://railpack.com/guides/installing-packages) · [Railway health checks](https://docs.railway.com/deployments/healthchecks) · [Railway volumes](https://docs.railway.com/volumes)
2. In Vercel, choose the Next.js preset with `frontend` as the root directory and Node.js 24. Enable Corepack by setting `ENABLE_EXPERIMENTAL_COREPACK` to `1`. Set the install command to `corepack pnpm install --frozen-lockfile` and the build command to `corepack pnpm build` so both use the project's pinned pnpm version. Set `ORIS_API_URL` to the Railway HTTPS origin and `ORIS_API_TOKEN` to the shared token in the environments you deploy. The CoinGecko key is used by Railway. [Vercel Corepack setup](https://vercel.com/docs/builds/configure-a-build#corepack) · [Vercel environment variables](https://vercel.com/docs/environment-variables)

After deployment, check the Vercel site's Forecast stream, Pools search and calculator, and all three Traders periods. The first leaderboard snapshot takes one background refresh to populate on an empty volume. A backend started mid-round with an empty volume publishes its first forecast at the next five-minute boundary.

## How CoinGecko API is used

- **BTC Forecast.** Coinbase supplies the live BTC/USD line and the opening price. One backend forecast is locked for everyone at the five-minute UTC boundaries used by Polymarket's BTC rounds. CoinGecko's Solana cbBTC swaps and pool candles determine the predicted moves, which Oris draws as a path sampled every 100 milliseconds. The site shows the shared directional win rate against Coinbase's closing price. The chart opens in a zoomed one-second view. Switch to **5m** to see the full forecast. [Forecast implementation](backend/src/forecast/window.rs) · [Example Polymarket round](https://polymarket.com/event/btc-updown-5m-1797093900)
- **Pools.** CoinGecko supplies the SOL quote, pool search, reserves, volume and swap counts. Pool Megafilter discovery feeds the active liquidity chart. Pool earnings combine CoinGecko liquidity with historical hourly volume and verified LP fee terms. Adaptive-fee pools can use historical fees from the venue. [CoinGecko client](backend/src/coingecko.rs) · [Earnings calculator](backend/src/earnings.rs)
- **Traders.** CoinGecko trades from featured and trending Solana pools identify active wallets. Wallet trade histories support the leaderboard and copy-trade replay. The backend updates the leaderboard hourly and ranks up to 20 wallets with positive realized PnL in each period. Win rate is the share of tokens with matched sales that made a realized profit in the selected period. [Trader analytics](backend/src/traders.rs)

## How Solana is used

The forecast inputs come from cbBTC swaps on Solana. Pools shows indexed Solana DEX pools, their contracts, recent activity and links to their venues. Oris reads Solana account data to verify fee terms for supported pools. Traders ranks Solana wallets and links each address to Solscan. The app runs in read-only mode.

## Built during Long Tail

From December 7 through 12, 2026, Oris went from dependency setup and the Tandem brand to a Next.js app and Rust market API. The team built the live BTC chart and locked projection, Solana pool discovery and fee estimates, shareable earnings cards, and the wallet leaderboard with period filters and copy-trade estimates.

## Screenshots

![Live BTC chart with a fixed five-minute forecast](docs/screenshots/btc-forecast.png)
![Solana liquidity and searchable pools](docs/screenshots/explore.png)
![Seven-day SOL / USDC fee estimate for a $1,000 deposit](docs/screenshots/pool-earnings.png)
![Solana trader leaderboard ranked by token-level win rate](docs/screenshots/traders.png)

[57-second demo of the earlier build](docs/oris-demo.webm)
