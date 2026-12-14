<picture>
  <source media="(prefers-color-scheme: dark)" srcset="frontend/public/branding/tandem/oris-lockup-reverse.svg">
  <img src="frontend/public/branding/tandem/oris-lockup.svg" alt="Oris" width="205">
</picture>

**Built solo by [Kage](https://github.com/0xcryptokage) for Long Tail.**

Oris puts a five-minute Bitcoin forecast beside live BTC/USD trades. You can watch the prediction play out, explore Solana liquidity pools and replay the trades of profitable wallets. Oris is read-only and requires no wallet connection.

[How the forecast works](#how-the-forecast-works) · [Run locally](#run-locally) · [Training and evaluation](backend/scripts/forecast-direction.md) · [Demo](docs/oris-demo.webm)

## Explore Oris

| Page | What to try |
| --- | --- |
| **Forecast** · `/` | Choose **5m** to see the complete dashed forecast. Switch to **1s** to follow the solid price line as it approaches each prediction. |
| **Traders** · `/traders` | Choose 24 hours, 7 days or 30 days. Compare wallet win rates and realized PnL, then estimate how a copy trade would have performed. |
| **Pools** · `/explore` | Search for a token, pair or pool address. Expand a row for trading activity and contract details. Use the money bag to estimate fees on a $1,000 deposit over seven days, or change the amount and period. |

Both calculators support sharing on X and downloading a JPG. The figures are historical estimates. Oris never places trades or supplies liquidity.

## How the forecast works

Every five minutes, the Rust backend publishes a single prediction for everyone. It locks the dashed line at the start of the round. A visitor who arrives halfway through sees the original prediction alongside the prices that have come in since then.

**CoinGecko supplies the training data and all 23 predictive inputs.** Oris combines hourly BTC/USD momentum with Solana cbBTC/USDC prices, volume and volatility from Orca, Meteora and ZeroFi, plus buying and selling pressure on Orca. Three XGBoost models use those signals.

| Model | What it estimates |
| --- | --- |
| Direction | Whether the closing price will be above or below the opening price |
| Magnitude | The size of the closing move and how far the price may swing along the way |
| Trajectory | How the price may rise or dip at each of the 299 seconds before the close |

The three estimates produce 300 one-second predictions. The chart interpolates between them every 100 milliseconds for smooth motion. The dashes show one possible path.

**Coinbase supplies the opening BTC/USD price, live trades and closing price.** The shared win rate counts one win when the forecast and the actual price move in the same direction over five minutes. Ties and missing closes are skipped. The tally persists across restarts and model updates. The round times align with Polymarket's five-minute BTC markets. Polymarket settlements are evaluated separately.

[Model code](backend/src/forecast/direction.rs) · [Round locking and scoring](backend/src/forecast/window.rs) · [Chart renderer](frontend/lib/bitcoin-forecast-plot.ts)

### Historical results

The models trained on October 16 through November 12, 2026. The following 28 days were reserved for testing. The same frozen predictions were scored against two price sources with different coverage.

| Five-minute direction check | Correct | Rounds | Win rate |
| --- | ---: | ---: | ---: |
| CoinGecko cbBTC/USDC pools | 3,872 | 7,043 | 54.98% |
| Coinbase BTC/USD, the live scoring source | 4,041 | 8,007 | 50.47% |

The pool check requires fresh quotes from multiple venues. On the same 8,007 Coinbase rounds the previous model scored 51.53%. The new version models movement throughout the round, but its five-minute BTC/USD accuracy declined in this test. Historical scores stay separate from the live tally.

[Reproduce the backtest](backend/scripts/forecast-direction.md)

## Solana data and calculations

- **Traders** refreshes hourly. CoinGecko trades from featured and trending pools identify candidate wallets. Oris ranks up to 20 wallets with positive realized PnL per period. Win rate measures the share of tokens with matched sales that produced a realized profit. [Ranking](backend/src/traders.rs) · [Trade replay](backend/src/traders/replay.rs)
- **Pools** uses CoinGecko for SOL prices, pool discovery, reserves, trading volume and swap counts. The liquidity chart covers qualifying active pools. Fee estimates use historical volume, liquidity and verified fee terms. Oris reads Solana accounts and venue data where needed to check fees. [Pool data](backend/src/coingecko.rs) · [Fee calculator](backend/src/earnings.rs)

## Run locally

Use Node.js 24 with Corepack, a stable Rust toolchain and a CoinGecko Pro key with on-chain and WebSocket access. Oris was tested with the Analyst plan. The trained models ship with the backend, so running the app does not require Python or a training download.

**1. Set up the Rust API** from the repository root.

```sh
cd backend
cp -n .env.example .env
```

Set `COINGECKO_API_KEY` in `backend/.env`. Keep the key on the server. Start the API in the same directory.

```sh
cargo run --locked
```

The default API address is `http://127.0.0.1:8080`. Check [API health](http://127.0.0.1:8080/health) before starting the frontend.

**2. Start Next.js** in a second terminal from the repository root.

```sh
cd frontend
corepack pnpm install --frozen-lockfile
corepack pnpm dev
```

Open [Forecast](http://localhost:3000), [Traders](http://localhost:3000/traders) or [Pools](http://localhost:3000/explore). If port 3000 is busy, use the address printed by Next.js. Set the server-only `ORIS_API_URL` if the API runs elsewhere.

On a fresh install, the first forecast appears at the next five-minute boundary once the required feeds are available. The leaderboard fills after the first wallet scan. Runtime snapshots and local backtests stay under `backend/data/`, outside Git.

### Checks

From `backend/`, run `cargo test --locked`. From `frontend/`, run `corepack pnpm typecheck` and `corepack pnpm build`. The [training guide](backend/scripts/forecast-direction.md) covers the additional Python tests and the comparison between Rust and XGBoost predictions.

## Deploy on Railway and Vercel

Generate a shared API token with `openssl rand -hex 32`. Set it as `ORIS_API_TOKEN` on both services.

| Service | Configuration |
| --- | --- |
| Railway | Choose `/backend` as the root, use Railpack and set `RAILPACK_RUST_VERSION=1.100.1` and `RAILPACK_BUILD_APT_PACKAGES=... cmake`. Add `COINGECKO_API_KEY` and the shared token. Set the health check to `/health`, generate an HTTPS domain and mount a volume at `/app/data` to retain the forecasts, tally and snapshots. |
| Vercel | Choose `frontend` as the root, Next.js and Node.js 24. Set `ENABLE_EXPERIMENTAL_COREPACK=1`, `ORIS_API_URL` to the Railway HTTPS origin and the shared token. Use `corepack pnpm install --frozen-lockfile` to install and `corepack pnpm build` to build. |

In the Railway backend service settings, set **Watch Paths** to `/backend/**` so GitHub pushes only redeploy the backend when files in that directory change.

[Railpack Rust](https://railpack.com/languages/rust) · [Build packages](https://railpack.com/guides/installing-packages) · [Railway health checks](https://docs.railway.com/deployments/healthchecks) · [Railway volumes](https://docs.railway.com/volumes) · [Vercel Corepack setup](https://vercel.com/docs/builds/configure-a-build#corepack) · [Vercel environment variables](https://vercel.com/docs/environment-variables)

## Design and demo

The interface uses the [Tandem identity](docs/tandem-brand.md), Sora type and [Liquid Glass](frontend/components/liquid-glass/LICENSE) panels. The [57-second demo](docs/oris-demo.webm) and screenshots below show an earlier build, before the latest forecast and glass updates.

<details>
<summary>View screenshots</summary>

![Bitcoin chart with the opening price and locked five-minute forecast](docs/screenshots/btc-forecast.png)
![Searchable Solana liquidity pools](docs/screenshots/explore.png)
![Seven-day SOL / USDC fee estimate for a $1,000 deposit](docs/screenshots/pool-earnings.png)
![Solana wallet leaderboard ranked by token win rate](docs/screenshots/traders.png)

</details>
