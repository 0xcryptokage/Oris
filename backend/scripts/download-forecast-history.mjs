import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as wait } from "node:timers/promises"

const backend = fileURLToPath(new URL("../", import.meta.url))
const day = 86_400
const minute = 60
const endDate = process.argv[2] ?? new Date().toISOString().slice(0, 10)
const includeOrderFlow = process.argv.includes("--order-flow")
const geckoOnly = process.argv.includes("--gecko-only")
const direction = process.argv.includes("--direction") || geckoOnly
const end = Date.parse(`${endDate}T00:00:00Z`) / 1_000
if (!Number.isSafeInteger(end) || end > Date.now() / 1_000) throw new Error("Pass a completed UTC date as YYYY-MM-DD")
const start = end - 28 * day
const directory = resolve(backend, "data", "forecast-backtest", endDate)
const orcaPool = "HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM"
const cbbtc = "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij"
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const orcaUrl = `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${orcaPool}`
const otherPools = {
  meteora: "7ubS3GccjhQY99AYNKXjNJqnXjaokEdfdV915xnCb96r",
  zerofi: "J2gBtnqvzBkWEeNHKrph5WRckxD1waWhVEjRUrUhGhjc",
}
const candleUrl = "https://api.exchange.coinbase.com/products/BTC-USD/candles"

if (!process.env.COINGECKO_API_KEY) process.loadEnvFile(resolve(backend, ".env"))
const key = process.env.COINGECKO_API_KEY?.trim()
if (!key) throw new Error("COINGECKO_API_KEY is required for the historical pool data")

let nextRequest = 0
let attempts = 0

async function download(url, query, headers) {
  const endpoint = `${url}?${new URLSearchParams(query)}`
  for (let attempt = 0; attempt < 4; attempt++) {
    if (direction) {
      if (++attempts > 3500) {
        throw new Error("Paused after 3,500 requests. Rerun --direction to resume from completed days.")
      }
      const now = Date.now()
      const slot = Math.max(nextRequest, now)
      nextRequest = slot + 180
      if (slot > now) await wait(slot - now)
    }
    try {
      const response = await fetch(endpoint, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) })
      if (response.ok) return await response.json()
      if (response.status !== 429 && response.status < 500) throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`)
      if (attempt === 3) throw new Error(`HTTP ${response.status} after retries from ${new URL(url).hostname}`)
      const retryAfter = Number(response.headers.get("retry-after"))
      await wait(Math.max(1_000 * 2 ** attempt, Number.isFinite(retryAfter) ? retryAfter * 1_000 : 0))
    } catch (error) {
      if (attempt === 3 || error.message.startsWith("HTTP ")) throw error
      await wait(1_000 * 2 ** attempt)
    }
  }
}

async function gather(name, from, step, fetchRange) {
  const ranges = []
  for (let left = from; left < end; left += step) ranges.push([left, Math.min(end, left + step)])
  const rows = new Map()
  for (let offset = 0; offset < ranges.length; offset += 3) {
    const batches = await Promise.all(ranges.slice(offset, offset + 3).map(([left, right]) => fetchRange(left, right)))
    for (const batch of batches) {
      for (const row of batch) rows.set(row[0], row)
    }
    if (offset % 30 === 0 || offset + 3 >= ranges.length) console.log(`${name} ${Math.min(offset + 3,ranges.length)}/${ranges.length} requests`)
    await wait(400)
  }
  return [...rows.values()].sort((a,b) => a[0]-b[0])
}

async function cached(name, create) {
  const file = resolve(directory, name)
  try {
    return JSON.parse(await readFile(file, "utf8"))
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const data = await create()
  await writeFile(file + ".tmp", JSON.stringify(data))
  await rename(file + ".tmp", file)
  return data
}

async function swapsBySecond() {
  async function gatherDay(left, right) {
    const totals = new Map()
    let requests = 0
    const cursors = new Set()
    const ids = new Set()
    let cursor = null
    do {
      const query = {
        from: String(left), to: String(right), per_page: "300",
        token: cbbtc, include_anomalous: "false",
      }
      if (cursor) query.cursor = cursor
      const result = await download(`${orcaUrl}/trades/range`, query, { "x-cg-pro-api-key": key })
      requests++

      if (!Array.isArray(result.data) || !Object.hasOwn(result.meta ?? {}, "next_cursor")) {
        throw new Error("CoinGecko returned an incomplete swap page")
      }
      for (const { id, attributes: swap } of result.data) {
        const time = Math.floor(Date.parse(swap.block_timestamp) / 1_000)
        if (!Number.isSafeInteger(time)) throw new Error("CoinGecko returned a swap without a valid timestamp")
        if (time < left || time >= right || swap.is_anomalous || ids.has(id)) continue
        const buy = swap.from_token_address === usdc && swap.to_token_address === cbbtc
        const sell = swap.from_token_address === cbbtc && swap.to_token_address === usdc
        if (!buy && !sell) throw new Error("CoinGecko returned a swap outside cbBTC/USDC")
        const quantity = Number(buy ? swap.to_token_amount : swap.from_token_amount)
        if (!Number.isFinite(quantity) || quantity <= 0) throw new Error("CoinGecko returned an invalid cbBTC swap amount")
        ids.add(id)
        const row = totals.get(time) ?? [time, 0, 0]
        row[buy ? 1 : 2] += quantity
        totals.set(time, row)
      }

      cursor = result.meta.next_cursor
      if (cursor !== null) {
        if (typeof cursor !== "string" || !cursor || cursors.has(cursor)) throw new Error("CoinGecko returned an invalid or repeated swap cursor")
        cursors.add(cursor)
        if (!direction) await wait(350)
      }
    } while (cursor)
    if (right - left >= day && ids.size === 0) throw new Error(`CoinGecko returned no swaps for ${iso(left)}`)
    console.log(`CoinGecko swaps ${iso(left)}: ${ids.size}`)
    return { requests, swaps: ids.size, seconds: [...totals.values()] }
  }

  const ranges = [[start - 120, start]]
  for (let left = start; left < end; left += day) ranges.push([left, left + day])
  const chunks = []
  const workers = direction ? 6 : 3
  if (direction) await mkdir(resolve(directory, "swap-days"), { recursive: true })
  for (let i = 0; i < ranges.length; i += workers) {
    chunks.push(...await Promise.all(ranges.slice(i, i + workers).map(([left, right]) =>
      direction ? cached(`swap-days/${left}.json`, () => gatherDay(left, right)) : gatherDay(left, right),
    )))
  }
  return {
    requests: chunks.reduce((n, chunk) => n + chunk.requests, 0),
    swaps: chunks.reduce((n, chunk) => n + chunk.swaps, 0),
    seconds: chunks.flatMap((chunk) => chunk.seconds).sort((a, b) => a[0] - b[0]),
  }
}

async function extraSignals() {
  const archive = JSON.parse(await readFile(resolve(directory, "range.json"), "utf8"))
  if (archive.start !== start || archive.end !== end) throw new Error("Expected an existing 28-day forecast archive")
  const headers = { "x-cg-pro-api-key": key }
  await cached("bitcoin-hourly.json", async () => {
    const data = await download("https://pro-api.coingecko.com/api/v3/coins/bitcoin/market_chart/range", {
      vs_currency: "usd", interval: "hourly", from: String(start - 2 * day), to: String(end),
    }, headers)
    if (!data.prices?.length) throw new Error("Missing Bitcoin price history")
    return data.prices.map(([ms, price]) => [ms / 1000, price])
  })
  for (const [name, address] of Object.entries(otherPools)) {
    await cached(`${name}-cbbtc.json`, () => gather(name, start - 3600, 4 * 3600, async (left, right) => {
      const data = await download(`https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${address}/ohlcv/second`, {
        aggregate: "15", limit: "1000", include_empty_intervals: "false", currency: "usd", before_timestamp: String(right - 1),
      }, headers)
      if (data.meta?.base?.symbol !== "cbBTC" || data.meta?.quote?.symbol !== "USDC") {
        throw new Error(`Unexpected pair in ${name} history`)
      }
      return data.data.attributes.ohlcv_list
        .filter(([time, , , , close, volume]) => time >= left && time + 15 <= right && close > 0 && volume > 0)
        .map(([time, , , , close, volume]) => [time + 15, close, volume])
    }))
  }
  const flow = await cached("orca-swaps.json", swapsBySecond)
  console.log(`Prepared ${endDate} with ${flow.swaps} swaps in ${attempts} new requests`)
}

const iso = (time) => new Date(time * 1_000).toISOString()
async function orcaHistory() {
  return gather("CoinGecko", start - 4 * 3_600, 4 * 3_600, async (_left, right) => {
    const data = await download(
      `${orcaUrl}/ohlcv/second`,
      { aggregate: "15", limit: "1000", include_empty_intervals: "true", currency: "usd", before_timestamp: String(right - 1) },
      { "x-cg-pro-api-key": key },
    )
    // Preserve the overlap in case the upstream response omits a trailing empty interval.
    return data.data.attributes.ohlcv_list.filter(([time, , , , close]) => time >= start - 4 * 3_600 && time < end && close > 0)
      .map(([time, , , , close]) => [time + 15, close])
  })
}
if (direction) {
  if (geckoOnly) {
    await mkdir(directory, { recursive: true })
    await cached("range.json", () => ({start, end}))
    await cached("orca-cbbtc.json", orcaHistory)
  }
  await extraSignals()
} else {
  await mkdir(directory, { recursive: true })
  await Promise.all([
    gather("Coinbase", start - 61 * minute, 299 * minute, async (left, right) => {
      const rows = await download(candleUrl, { granularity: "60", start: iso(left), end: iso(right) })
      return rows.filter(([time]) => time >= left && time < right)
    }).then((rows) => writeFile(resolve(directory, "btc-usd.json"), JSON.stringify(rows))),
    orcaHistory().then((rows) => writeFile(resolve(directory, "orca-cbbtc.json"), JSON.stringify(rows))),
    includeOrderFlow ? swapsBySecond().then((data) => writeFile(resolve(directory, "orca-swaps.json"), JSON.stringify(data))) : null,
  ])
  await writeFile(resolve(directory, "range.json"), JSON.stringify({ start, end }))
  console.log(`Stored historical data in ${directory}`)
}
