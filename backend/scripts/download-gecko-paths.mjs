// Only request closed, traded seconds. One complete UTC day per cache file.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const backend = fileURLToPath(new URL("../", import.meta.url))
const root = resolve(backend, "data/forecast-backtest/gecko-seconds")
const pools = {
  orca: "HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM",
  meteora: "7ubS3GccjhQY99AYNKXjNJqnXjaokEdfdV915xnCb96r",
  zerofi: "J2gBtnqvzBkWEeNHKrph5WRckxD1waWhVEjRUrUhGhjc",
}
const day = 86400
const from = Date.parse("2026-10-16T00:00:00Z") / 1000
const to = Date.parse("2026-12-11T00:00:00Z") / 1000
const cap = 3500
let requests = 0, cursor = 0, pages = 0, prints = 0

async function page(pool, before) {
  const url = new URL("https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/" + pool + "/ohlcv/second")
  url.search = new URLSearchParams({ before_timestamp: before, aggregate: 1, limit: 1000,
    include_empty_intervals: "false", currency: "usd" })
  if (!process.env.COINGECKO_API_KEY) process.loadEnvFile(resolve(backend, ".env"))
  const key = process.env.COINGECKO_API_KEY?.trim()
  if (!key) throw Error("CoinGecko key required for missing days")
  for (let retry = 0; retry < 4; retry++) {
    if (++requests > cap) throw Error("CoinGecko history budget reached. Completed days are saved.")
    const slot = Math.max(cursor, Date.now())
    cursor = slot + 170
    await wait(Math.max(0, slot-Date.now()))
    const res = await fetch(url, { headers: { "x-cg-pro-api-key": key }, redirect: "error",
      signal: AbortSignal.timeout(18000) })
    if (res.ok) {
      const {data, meta} = await res.json()
      if (meta?.base?.symbol !== "cbBTC" || meta?.quote?.symbol !== "USDC")
        throw Error("Unexpected market in CoinGecko response")
      const rows = data?.attributes?.ohlcv_list
      if (!Array.isArray(rows) || rows.length === 0) throw Error("No trade history at " + before)
      return rows
    }
    if (retry === 3 || (res.status < 500 && res.status !== 429)) throw Error("CoinGecko HTTP " + res.status)
    await wait(Math.max(Number(res.headers.get("retry-after")) * 1000 || 0, 1200 * (2 ** retry)))
  }
}

async function collect([name, start]) {
  const date = new Date(start * 1000).toISOString().slice(0, 10)
  const path = resolve(root, date + "-" + name + ".json")
  try {
    const cached = JSON.parse(await readFile(path, "utf8"))
    if (cached.start !== start || cached.pool !== pools[name] || !Array.isArray(cached.rows) ||
        (!cached.rows.length && !cached.confirmedEmpty))
      throw Error("Bad archive for " + date + " " + name)
    return cached.rows.length
  } catch (e) {
    if (e.code !== "ENOENT") throw e
  }
  let before = start + day - 1
  const tape = new Map()
  while (before >= start) {
    const block = await page(pools[name], before)
    let oldest = before + 1
    for (const [time, , , , close, volume] of block) {
      if (!Number.isSafeInteger(time) || time > before || !Number.isFinite(close) || close <= 0 ||
          !Number.isFinite(volume) || volume < 0) throw Error("Malformed one-second candle " + name)
      oldest = Math.min(oldest, time)
      if (time >= start && volume > 0) tape.set(time + 1, close)
    }
    before = oldest - 1
  }
  if (!tape.size) {
    // A pool can stop trading. Require independent agreement from the
    // 15-second archive before treating a full day as inactive.
    const archive = date < "2026-11-13" ? "2026-11-13" : "2026-12-11"
    const candles = JSON.parse(await readFile(resolve(root, "..", archive, name+"-cbbtc.json"), "utf8"))
    if (candles.some(([end]) => end > start && end <= start + day))
      throw Error("One-second and 15-second archives disagree on " + date + " for " + name)
    console.log("No trades in either archive", date, name)
  }
  const rows = [...tape.entries()].sort((a,b)=>a[0]-b[0])
  await writeFile(path+".tmp",JSON.stringify({ start, pool: pools[name], confirmedEmpty: !rows.length, rows }))
  await rename(path+".tmp",path)
  return rows.length
}

await mkdir(root,{recursive:true})
const queue = []
for (let time = from; time < to; time += day) {
  for (const name of Object.keys(pools)) queue.push([name, time])
}
const total = queue.length
async function worker() {
  while (queue.length) {
    const count = await collect(queue.shift())
    prints += count
    if (++pages % 12 === 0 || pages === 1)
      console.log(pages, "of", total, "pool days,", prints, "traded seconds,", requests, "requests")
  }
}
await Promise.all(Array.from({length:5},worker))
console.log("Finished", pages, "pool days,", prints, "observations,", requests, "new requests")
