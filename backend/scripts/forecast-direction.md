# Five-minute BTC forecast

The Rust worker runs three XGBoost models from `src/forecast/gecko-path.json`. All features and training outcomes come from CoinGecko. The Coinbase BTC/USD opening price converts predicted relative moves into display prices. Coinbase also supplies the solid line and the closing direction used in the saved win rate. Historical tests never add to this tally.

## Train the current model

Run from `backend/` with Node 24 and the Python environment below. On macOS install OpenMP with `brew install libomp` if necessary. Keep the Pro key in `.env`. The downloads read through the local cache and can consume CoinGecko credits on a fresh machine. Each download command stops after 3,500 requests. Rerun it to resume from saved days.

```sh
python3 -m venv data/forecast-venv
data/forecast-venv/bin/python -m pip install -r scripts/requirements-direction.txt
node scripts/download-forecast-history.mjs 2026-11-13 --gecko-only
node scripts/download-forecast-history.mjs 2026-12-11 --gecko-only
node scripts/download-gecko-paths.mjs
data/forecast-venv/bin/python -B -m unittest discover -s scripts -p 'test*forecast*.py'
data/forecast-venv/bin/python -B scripts/gecko_forecast.py
```

The trainer writes three UBJ models, frozen calls, a binary array of all paths, scores and a self-contained hourly replay in `data/forecast-backtest/gecko-path/`. To replace the embedded model, export it and check that Rust matches Python before rebuilding.

```sh
data/forecast-venv/bin/python -B scripts/export_gecko.py
cargo test --locked forecast:: -- --include-ignored
cargo build --locked
```

### How the three models work

- The 23 opening features combine [CoinGecko Bitcoin history](https://docs.coingecko.com/reference/coins-id-market-chart-range), [cbBTC/USDC prices and volumes](https://docs.coingecko.com/reference/pool-ohlcv-contract-address) from Orca, Meteora and ZeroFi, and [Orca swap history](https://docs.coingecko.com/reference/pool-trades-contract-address-range). The latest traded 15-second close stands in for the pre-opening swap. Computed volatility and reference prices have a 30-second buffer. Order flow has a five-second buffer and hourly momentum uses a one-hour buffer. Actual historical feed delays are unknown.
- One-second pool candles supply outcomes. At each traded second the reference uses the median of the latest available USD closes from venues active within 120 seconds. A quiet interval carries the last price for up to 60 seconds. Both boundaries need two active venues. Ties and missing quotes are excluded. Complete paths also require 15 or more traded seconds with no expired quotes. These filters favor active periods.
- **Direction** estimates the sign of the five-minute change. **Magnitude** estimates the absolute closing move and the largest departure from the opening-to-close line. **Trajectory** learns the shape of those departures at 299 interior seconds. Only completed historical targets use realized closes. The model receives opening features at inference.
- A symmetric 17-second triangular filter smooths the predicted departures. The worker scales the shape to the estimated excursion, damping weak shapes with a peak below 0.02. It adds the signed closing trend in log returns. Both endpoints stay pinned. No randomness or subsequent live prices enter the path. This is one scenario. Individual turns carry substantial uncertainty.
- The worker exposes 301 points including the opening and accepts saved 15-second projections from earlier versions until the next round. The live tally still counts only five-minute direction.

### December 13, 2026 evaluation

The archive contained 392,123 pool observations for training on October 16 through November 12 UTC and 714,556 for testing on November 13 through December 10 UTC. The final training week was used for development before refitting on the 28 training days. Direction used 4,756 rounds. Magnitude and trajectory used 3,474 complete paths.

| Historical check | Correct | Total | Rate |
| --- | ---: | ---: | ---: |
| Five-minute direction on CoinGecko cbBTC | 3,872 | 7,043 | 54.98% |
| One-second direction on cbBTC, excluding unchanged seconds | 94,870 | 187,808 | 50.51% |
| Five-minute direction on Coinbase BTC/USD | 4,041 | 8,007 | 50.47% |
| Previous classifier on the same Coinbase rounds | 4,126 | 8,007 | 51.53% |

Of 8,064 test openings, 8,008 had valid inputs. There were 6,038 complete pool paths. Their median predicted high-to-low swing was 24.19 basis points against 32.49 observed. The separate Coinbase comparison uses already frozen forecasts and the same rounds as the previous classifier. It shows no improvement in live-feed direction accuracy. Pool prices can be affected by venue-specific trading, fees and stale quotes. Neither score measures Polymarket settlement success.

For the optional Coinbase comparison, run `data/forecast-venv/bin/python -B scripts/score_gecko_calls.py` with the previous direction archive and BTC/USD minute data present. If the first offline path experiment is also cached, the script creates `gecko-path/live-feed/replay.html` comparing both versions on 265 Coinbase rounds. December 1 accounts for 154 of those rounds. The old offline experiment and classifier below are independent of the current training pipeline.

## Historical classifier and ridge comparison

Run from `backend/` with Node 24 and Python 3.9–3.12. On macOS, XGBoost needs the OpenMP runtime (`brew install libomp`).

```sh
python3 -m venv data/forecast-venv
data/forecast-venv/bin/python -m pip install -r scripts/requirements-direction.txt
data/forecast-venv/bin/python -B scripts/test_forecast_direction.py
data/forecast-venv/bin/python -B scripts/forecast_direction.py
```

The Python commands use local files. For a fresh checkout, prepare the history before running the last command. These downloads use CoinGecko credits and read the server key from `.env`. The base archives include prices from Coinbase and CoinGecko. Each `--direction` run stops after 3,500 requests. If it reaches that limit, rerun the loop to reuse completed files and resume from the last saved days.

```sh
for end in 2026-11-13 2026-12-11
do
  if [ ! -f "data/forecast-backtest/$end/btc-usd.json" ]; then
    node scripts/download-forecast-history.mjs "$end" || exit 1
  fi
  node scripts/download-forecast-history.mjs "$end" --direction || exit 1
done
```

## What is measured

The first 28 UTC days (October 16 through November 12, 2026) supply the training data. The model stays frozen for the next 28 days (November 13 through December 10). Each round opens on a five-minute boundary. Training excludes warmup rounds and any target touching the first test opening.

- **Inputs** come from CoinGecko. The model uses [hourly Bitcoin/USD momentum](https://docs.coingecko.com/reference/coins-id-market-chart-range) with a one-hour buffer. Faster moves, volatility, volume and confirmation across Orca, Meteora and ZeroFi come from [Solana cbBTC/USDC pool candles](https://docs.coingecko.com/reference/pool-ohlcv-contract-address) and signed Orca swap quantities. Each pool's momentum is calculated within that pool.
- **The previous model replay** uses the original ridge endpoint calculation. The archive lacks exact WebSocket arrival order, so the latest traded 15-second close approximates the opening swap. Equal timestamps prefer Orca, then Meteora, then ZeroFi. Both models receive the same opening gap. The reference candle ends at least 30 seconds before the opening.
- **Timing** assumes the last traded close through the opening and five seconds of delay for swap quantities. The second replay applies 15 and 30 seconds respectively to the same trained model. Both use historical timestamps, so neither measures actual delivery times or subsequent provider corrections.
- **Scoring** compares the last completed Coinbase BTC/USD minute close at the opening and five minutes later. Each comparison scores the same rounds for all three methods. Missing data and ties are excluded. This measures Coinbase direction. It does not measure Polymarket settlements, trading returns or the accuracy of the path between endpoints.

`calls.csv` records each primary call and outcome as +1 for Up and −1 for Down. `report.json` contains totals, exclusions, weekly results and approximate 95% intervals from 10,000 paired resamples of whole UTC days. The experiment counts a gain as supported only if the lower bound exceeds 50% for XGBoost and zero for both paired differences under both timing assumptions. The result never changes the live weights automatically.

## Export and verify the model

`data/forecast-venv/bin/python -B scripts/export_xgboost.py` replaces the checked-in model with the trained classifier from the replay. It exports numeric splits, missing-value branches, leaf contributions and the initial margin. This historical export stays separate from the current CoinGecko-only weights.

The prior classifier selected Up or Down once per round. Its chart drew a representative path for that side using CoinGecko cbBTC/USDC returns from the training period. The exporter groups windows by realized volatility before the opening, then averages the central 80% of historical moves at each 15-second step. These points illustrate the selected direction. The classifier does not estimate individual future prices.

## Check resolved Polymarket directions

Run the downloader once, then compare as often as needed offline.

```sh
node scripts/download-polymarket-settlements.mjs 2026-12-11 --directions
node scripts/compare-polymarket-directions.mjs
```

The comparison uses [Polymarket's closed events](https://docs.polymarket.com/api-reference/events/list-events), matches UTC opening and closing times, and accepts only a single winning Up or Down outcome. It ignores BTC price fields. The private files `polymarket.json` and `polymarket.csv` in the direction output directory contain totals and individual calls with market links. These results never contribute to the public, all-model Coinbase tally.

Across 8,007 matched historical calls, XGBoost won 3,955 against Polymarket (49.39%) and 4,126 against Coinbase (51.53%). The two outcomes agreed in 7,086 rounds. The prior ridge replay won 3,977 against Polymarket (49.67%). The results do not establish a predictive advantage for XGBoost.

## One-second path backtest

This experiment runs offline. Start with the two history archives, the trained direction classifier, its frozen calls and the resolved Polymarket directions from the steps above. Run from `backend/`.

```sh
node scripts/download-btc-seconds.mjs
data/forecast-venv/bin/python -B -m unittest discover -s scripts -p 'test_forecast*.py'
data/forecast-venv/bin/python -B scripts/forecast_path.py
```

Open `data/forecast-backtest/path/replay.html` locally. Choose a UTC round, press Replay and use the slider or arrow keys on the chart to inspect each second. Zoom to new path adjusts the vertical scale and clips values outside it. The numbers above the chart still show all three prices. The default scale uses the full recorded range so the chart stays still during playback. Only the replay renderer uses that range. The directory also holds two trained models, the underlying paths in `replay.npz` and the scores in `report.json`.

The downloader uses [public Coinbase trades](https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/public/get-public-market-trades) for one rotating five-minute window in each three-hour block, and [archived Coinbase trades from Tardis](https://docs.tardis.dev/historical-data-details/coinbase) for all rounds on November 1 and December 1. It caches completed UTC days and caps each run at 3,600 public requests. No API key is needed for this step. It uses the last trade in each second, carries forward the last price in quiet seconds and rejects a window if a gap exceeds 15 seconds or any minute close disagrees with the Coinbase archive.

Both XGBoost regressors use the same 23 CoinGecko inputs available under the opening timing assumptions above. The first estimates five signed returns from the opening to each minute using 7,736 prior rounds. The second learns how far each of the 295 other seconds departs from a straight line between minute values in log prices. It uses 380 verified training rounds with equal total weight per UTC day. At prediction time only estimated minute values enter that calculation. The classifier supplies the five-minute direction, with a minimum move of 0.01 basis point. Every forecast is fixed from the opening. The comparison samples the earlier six profiles with the same log interpolation as the app.

Of 504 requested test windows, 238 failed the minute check and one lacked a scored call. The remaining 265 span 28 days, with 154 from December 1. This sampling and filtering can bias the results. An earlier version of the path model was inspected on the same 265 rounds before revising the minute targets. The separate minute check excludes those rounds.

| Direction of each move | Rounds | Non-flat moves | Current line | One-second model |
| --- | ---: | ---: | ---: | ---: |
| One second | 265 | 55,523 | 50.51% | 50.02% |
| 15 seconds | 265 | 5,241 | 51.08% | 51.17% |
| One minute | 265 | 1,322 | 50.38% | 49.09% |
| One minute in the other rounds | 7,742 | 38,689 | 50.85% | 50.07% |

The table counts correctly signed changes from one checkpoint to the next. A flat prediction misses an actual move. The report also shows results with equal weight per day and a paired 95% interval from 10,000 resamples of days. Both paths preserve all 8,007 original five-minute calls by design. The movement results do not support replacing the original six profiles with that experimental path.
