import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as wait } from "node:timers/promises"
import { calibrate, candleStep, probability, readPriceGap } from "./polymarket-price-gap.mjs"

const backend = fileURLToPath(new URL("../", import.meta.url))
const directory = resolve(backend, "data", "polymarket-live-test")
const stateFile = resolve(directory, "test.json")
const summaryFile = resolve(directory, "summary.json")
const lockFile = resolve(directory, "collector.lock")
const eventUrl = "https://gamma-api.polymarket.com/events/slug/btc-updown-5m-"
const bookUrl = "https://clob.polymarket.com/book"
const candleUrl = "https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM/ohlcv/second"
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const roundLength = 5 * minute
const secondsLeft = 30
const candleLag = 30
const shares = 5
const minBuyNotional = 1
const minEdge = 0.05
const quoteAge = 10_000
const orderDelay = 1_000
const timeZone = "America/Toronto"
const localDay = new Intl.DateTimeFormat("en-CA", { timeZone })
const iso = (time) => new Date(time).toISOString()

function values(value) {
  const array = typeof value === "string" ? JSON.parse(value) : value
  return Array.isArray(array) ? array : []
}

function unpackEvent(event, start) {
  if (event.slug !== `btc-updown-5m-${start / 1_000}` ||
      Date.parse(event.startTime) !== start || Date.parse(event.endDate) !== start + roundLength) return null
  const market = event.markets?.find((market) => market.slug === event.slug)
  const rule = market?.description ?? ""
  if (!rule.includes("btc-usd-twap-60s-streams") ||
      !rule.includes("60-second time-weighted average price") ||
      !rule.includes("60-second TWAP at the beginning")) return null
  const outcomes = values(market.outcomes)
  const tokens = values(market.clobTokenIds)
  const upIndex = outcomes.indexOf("Up")
  const downIndex = outcomes.indexOf("Down")
  if (outcomes.length !== 2 || upIndex < 0 || downIndex < 0) return null
  return { market, tokens, upIndex, downIndex, metadata: event.eventMetadata }
}

function feeSchedule(market) {
  if (market.feesEnabled === false) return { rate: 0, exponent: 1 }
  const fee = market.feeSchedule
  if (market.feesEnabled !== true || !Number.isFinite(fee?.rate) || fee.rate < 0 || fee.rate > 1 ||
      !Number.isFinite(fee.exponent) || fee.exponent <= 0) return null
  return { rate: fee.rate, exponent: fee.exponent }
}

function levels(orders, direction) {
  if (!Array.isArray(orders)) return []
  return orders.map(({ price, size }) => [Number(price), Number(size)])
    .filter(([price, size]) => price > 0 && price < 1 && Number.isFinite(size) && size > 0)
    .sort((a, b) => (a[0] - b[0]) * direction)
}

export function valueOrderBook(book, token, fee, asOf) {
  const timestamp = Number(book.timestamp)
  const minimum = Number(book.min_order_size)
  // The exchange clock can lead ours slightly. Use local receipt time for the decision cutoff.
  if (book.asset_id !== token || !Number.isSafeInteger(timestamp) || timestamp > asOf + 1_000 ||
      asOf - timestamp > quoteAge || !Number.isFinite(minimum) || minimum <= 0) return null
  const asks = levels(book.asks, 1)
  const bids = levels(book.bids, -1)
  const ask = asks[0]?.[0] ?? null
  const bid = bids[0]?.[0] ?? null
  if (ask !== null && bid !== null && bid > ask) return null

  let remaining = shares
  let cost = 0
  let fees = 0
  for (const [price, size] of asks) {
    const filled = Math.min(size, remaining)
    cost += filled * price
    fees += filled * fee.rate * (price * (1 - price)) ** fee.exponent
    remaining -= filled
    if (remaining <= 1e-8) break
  }
  const notional = minimum <= shares && remaining <= 1e-8 ? cost : null
  const allIn = notional !== null && notional >= minBuyNotional - 1e-8 ? (cost + fees) / shares : null
  return { timestamp, receivedAt: asOf, ask, bid, notional, allIn, fees: allIn === null ? null : fees, available: shares - remaining }
}

export function chooseSide(upProbability, quotes) {
  const up = quotes.up.allIn === null ? -Infinity : upProbability - quotes.up.allIn
  const down = quotes.down.allIn === null ? -Infinity : 1 - upProbability - quotes.down.allIn
  if (Math.max(up, down) < minEdge) return null
  return up >= down ? "up" : "down"
}

export function marketMidpoint(up, down) {
  // The opposite side's quote can bound a probability, but fills require an actual ask.
  const lower = Math.max(up.bid ?? -Infinity, down.ask === null ? -Infinity : 1 - down.ask)
  const upper = Math.min(up.ask ?? Infinity, down.bid === null ? Infinity : 1 - down.bid)
  return Number.isFinite(lower) && Number.isFinite(upper) && lower <= upper + 1e-9 ? (lower + upper) / 2 : null
}

async function get(url, options = {}) {
  const response = await fetch(url, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(options.timeout ?? 4_000),
    headers: options.headers,
  })
  if (!response.ok) throw new Error(`${new URL(url).hostname} HTTP ${response.status}`)
  return response.json()
}

async function getMarket(start) {
  return unpackEvent(await get(eventUrl + start / 1_000), start)
}

async function getCoinGeckoGap(start, target, key, timeout) {
  const query = new URLSearchParams({ aggregate: String(candleStep), limit: "36", include_empty_intervals: "true", currency: "usd" })
  const response = await get(`${candleUrl}?${query}`, { headers: { "x-cg-pro-api-key": key }, timeout })
  const available = target / 1_000 - candleLag
  const rows = response.data.attributes.ohlcv_list
  const candles = new Map(rows.map(([time, , , , close]) => [time + candleStep, close])
    .filter(([end, close]) => end <= available && Number.isFinite(close) && close > 0))
  return readPriceGap(candles, start / 1_000, available)
}

async function getBook(token, fee, deadline) {
  const book = await get(`${bookUrl}?token_id=${token}`, { timeout: Math.max(1, deadline - Date.now()) })
  const received = Date.now()
  return received <= deadline ? valueOrderBook(book, token, fee, received) : null
}

async function capture(start, target, model, key) {
  const skip = (reason) => ({ start, target, status: "skipped", reason })
  try {
    const [event, firstGap] = await Promise.all([getMarket(start), getCoinGeckoGap(start, target, key)])
    if (!event?.market.acceptingOrders || event.market.closed) return skip("market unavailable")
    const fee = feeSchedule(event.market)
    if (!fee) return skip("fee schedule unavailable")
    const tokens = { up: event.tokens[event.upIndex], down: event.tokens[event.downIndex] }
    if (!Object.values(tokens).every((token) => typeof token === "string" && /^\d+$/.test(token))) return skip("outcome token unavailable")
    let gap = firstGap
    if (!gap && Date.now() < target - 6_000) {
      await wait(Math.max(0, target - 6_000 - Date.now()))
      gap = await getCoinGeckoGap(start, target, key)
    }
    if (Date.now() >= target - 250) return skip("inputs missed the checkpoint")

    await wait(Math.max(0, target - 1_500 - Date.now()))
    const [up, down, finalGap] = await Promise.all([
      getBook(tokens.up, fee, target), getBook(tokens.down, fee, target),
      gap ?? getCoinGeckoGap(start, target, key, Math.max(1, target - Date.now())),
    ])
    if (Date.now() > target) return skip("inputs missed the checkpoint")
    if (!finalGap) return skip("CoinGecko opening or cutoff candle unavailable")
    if (!up || !down) return skip("fresh paired order books unavailable")
    const prediction = probability(model, finalGap.gap)
    const marketUp = marketMidpoint(up, down)
    const side = chooseSide(prediction, { up, down })
    const row = {
      start, target, status: "captured", capturedAt: Date.now(), prediction, marketUp, gap: finalGap.gap,
      priceToBeat: event.metadata?.priceToBeat ?? null,
      latestProxy: finalGap.last, openingProxy: finalGap.average,
      up, down, signal: side, fill: null,
    }

    if (side) {
      await wait(Math.max(0, target + orderDelay - Date.now()))
      try {
        const execution = await getBook(tokens[side], fee, target + orderDelay + 2_500)
        const entry = side === "up" ? up : down
        if (execution?.allIn != null && execution.allIn <= entry.allIn + 1e-9) row.fill = execution
      } catch {
        // A missing post-decision quote leaves the entry unfilled.
      }
    }
    return row
  } catch (error) {
    return skip(error.message)
  }
}

export async function getSettlement(start) {
  const event = await getMarket(start)
  if (!event?.market.closed || event.market.resolutionStatus !== "resolved") return null
  const prices = values(event.market.outcomePrices).map(Number)
  const up = prices[event.upIndex]
  const down = prices[event.downIndex]
  const priceToBeat = event.metadata?.priceToBeat
  const finalPrice = event.metadata?.finalPrice
  if (!((up === 1 && down === 0) || (up === 0 && down === 1)) ||
      !Number.isFinite(priceToBeat) || priceToBeat <= 0 || !Number.isFinite(finalPrice) || finalPrice <= 0 ||
      Number(finalPrice >= priceToBeat) !== up) return null
  return { up, priceToBeat, finalPrice, recordedAt: Date.now() }
}

async function train() {
  const archive = resolve(backend, "data", "forecast-backtest", "2026-12-11")
  const read = async (name) => JSON.parse(await readFile(resolve(archive, name), "utf8"))
  const [pool, settlements] = await Promise.all([read("orca-cbbtc.json"), read("polymarket-settlements.json")])
  const candles = new Map(pool)
  const trainingCutoff = Date.parse("2026-12-07T00:00:00Z") / 1_000 - 900
  const training = settlements.flatMap((round) => {
    if (!round.currentRules || round.time + roundLength / 1_000 > trainingCutoff) return []
    const available = round.time + roundLength / 1_000 - secondsLeft - candleLag
    const gap = readPriceGap(candles, round.time, available)
    const complete = Array.from({ length: 21 }, (_, i) => candles.get(available - i * candleStep)).every((price) => price > 0)
    return gap && complete ? [{ latestGap: gap.gap, actualUp: round.up }] : []
  })
  if (training.length < 200) throw new Error("No usable fixed calibration archive")
  return { ...calibrate(training, "latestGap"), training: training.length, trainingCutoff }
}

export function summarize(state) {
  const rows = Object.values(state.rounds)
  const captured = rows.filter(({ status }) => status === "captured")
  const settled = captured.filter(({ settlement }) => settlement)
  const marketSamples = settled.filter(({ marketUp }) => Number.isFinite(marketUp))
  const recordedFills = captured.filter(({ fill }) => fill)
  const executableFills = recordedFills.filter(({ fill }) => {
    const notional = fill.notional ?? shares * fill.allIn - fill.fees
    return Number.isFinite(notional) && notional >= minBuyNotional - 1e-8
  })
  const fills = executableFills.filter(({ settlement }) => settlement)
  const average = (rows, f) => rows.length ? rows.reduce((total, row) => total + f(row), 0) / rows.length : null
  const gain = ({ signal, fill, settlement }) => shares * (Number(signal === (settlement.up ? "up" : "down")) - fill.allIn)
  const byDate = {}
  for (const row of fills) {
    const date = localDay.format(row.start)
    byDate[date] = (byDate[date] ?? 0) + gain(row)
  }
  const skips = {}
  for (const row of rows.filter(({ status }) => status === "skipped")) skips[row.reason] = (skips[row.reason] ?? 0) + 1
  return {
    startedAt: iso(state.startedAt), captureEndsAt: iso(state.captureEndsAt), status: state.status,
    captured: captured.length, settled: settled.length, signals: captured.filter(({ signal }) => signal).length,
    fills: executableFills.length, settledFills: fills.length,
    excludedBelowBuyMinimum: recordedFills.length - executableFills.length,
    knownOpeningAtDecision: captured.filter(({ priceToBeat }) => priceToBeat > 0).length,
    accuracy: average(settled, ({ prediction, settlement }) => Number((prediction >= 0.5) === Boolean(settlement.up))),
    modelBrier: average(settled, ({ prediction, settlement }) => (prediction - settlement.up) ** 2),
    pairedProbabilityRounds: marketSamples.length,
    modelBrierOnMarketSamples: average(marketSamples, ({ prediction, settlement }) => (prediction - settlement.up) ** 2),
    marketBrier: average(marketSamples, ({ marketUp, settlement }) => (marketUp - settlement.up) ** 2),
    simulatedPnl: fills.length ? fills.reduce((total, row) => total + gain(row), 0) : null,
    simulatedSpend: fills.length ? fills.reduce((total, row) => total + shares * row.fill.allIn, 0) : null,
    byDate, skips,
  }
}

async function readState() {
  try {
    return JSON.parse(await readFile(stateFile, "utf8"))
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

async function save(state) {
  await writeFile(`${stateFile}.tmp`, JSON.stringify(state))
  await rename(`${stateFile}.tmp`, stateFile)
  await writeFile(`${summaryFile}.tmp`, JSON.stringify(summarize(state), null, 2) + "\n")
  await rename(`${summaryFile}.tmp`, summaryFile)
}

function checkpoint(start) {
  return start + roundLength - secondsLeft * 1_000
}

async function run() {
  if (process.argv.includes("--status")) {
    const state = await readState()
    console.log(JSON.stringify(state ? summarize(state) : { status: "not started" }, null, 2))
    return
  }

  await mkdir(directory, { recursive: true })
  const lock = await open(lockFile, "wx")
  const abort = new AbortController()
  process.on("SIGINT", () => abort.abort())
  process.on("SIGTERM", () => abort.abort())
  try {
    await lock.writeFile(String(process.pid))
    if (!process.env.COINGECKO_API_KEY) process.loadEnvFile(resolve(backend, ".env"))
    const key = process.env.COINGECKO_API_KEY?.trim()
    if (!key) throw new Error("COINGECKO_API_KEY is required")
    let state = await readState()
    if (!state) {
      const model = await train()
      const startedAt = Date.now()
      state = { startedAt, captureEndsAt: startedAt + 3 * day, model, status: "running", rounds: {} }
    }
    if (state.status === "complete") {
      console.log(JSON.stringify(summarize(state), null, 2))
      return
    }
    state.status = "running"
    await save(state)
    console.log(`Read-only test started ${iso(state.startedAt)} with ${state.model.training} training rounds. Capture ends ${iso(state.captureEndsAt)}.`)
    const nextCheck = new Map()
    while (!abort.signal.aborted) {
      const now = Date.now()
      const start = Math.floor(now / roundLength) * roundLength
      const target = checkpoint(start)
      const eligible = target - 12_000 >= state.startedAt && target <= state.captureEndsAt && !state.rounds[start]
      if (eligible && now >= target - 12_000) {
        const row = now < target - 3_500 ? await capture(start, target, state.model, key)
          : { start, target, status: "skipped", reason: "collector missed the capture window" }
        state.rounds[start] = row
        await save(state)
        console.log(`${iso(start)} ${row.status} ${row.reason ?? (row.signal ? `${row.signal} signal, ${row.fill ? "simulated fill" : "no fill"}` : "no signal")}`)
        continue
      }

      const pending = Object.values(state.rounds).filter((row) => row.status === "captured" && !row.settlement)
      const closeEnough = pending.filter((row) => now >= row.start + roundLength + 120_000 && now >= (nextCheck.get(row.start) ?? 0))
      if ((now > state.captureEndsAt && pending.length === 0) || now >= state.captureEndsAt + hour) {
        state.status = "complete"
        break
      }
      if (closeEnough.length && (!eligible || now < target - 18_000)) {
        let changed = false
        await Promise.all(closeEnough.slice(0, 4).map(async (row) => {
          nextCheck.set(row.start, Date.now() + minute)
          try {
            const settlement = await getSettlement(row.start)
            if (!settlement) return
            row.settlement = settlement
            changed = true
            console.log(`${iso(row.start)} settled ${settlement.up ? "Up" : "Down"}`)
          } catch {
            // Pending settlements are retried on the next cycle.
          }
        }))
        if (changed) await save(state)
      }

      const nextWarmup = eligible ? target - 12_000 : checkpoint(start + roundLength) - 12_000
      try {
        await wait(Math.max(100, Math.min(10_000, nextWarmup - Date.now())), undefined, { signal: abort.signal })
      } catch (error) {
        if (error.name !== "AbortError") throw error
      }
    }
    if (state.status !== "complete") state.status = "paused"
    await save(state)
    console.log(JSON.stringify(summarize(state), null, 2))
  } finally {
    await lock.close()
    await rm(lockFile, { force: true })
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) await run()
