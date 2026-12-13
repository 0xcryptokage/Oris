// Only training targets and evaluation prices come from these trades.
// Keep the exchange's last print in each second, never the next print.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { setTimeout as wait } from "node:timers/promises"
import { createGunzip } from "node:zlib"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const root = fileURLToPath(new URL("../data/forecast-backtest/", import.meta.url))
const destination = resolve(root, "seconds")
const day = 86400
const duration = 300
const cap = 3600
let attempts = 0
let nextSlot = 0

async function request(url) {
  for (let retry = 0; retry < 4; retry++) {
    const now = Date.now()
    const slot = Math.max(nextSlot, now)
    nextSlot = slot + 220
    if (slot > now) await wait(slot - now)
    if (++attempts > cap) throw Error("Request budget reached. Completed days are cached.")
    const res = await fetch(url, { signal: AbortSignal.timeout(90000) })
    if (res.ok) return res
    if (retry === 3 || (res.status !== 429 && res.status < 500)) throw Error(`HTTP ${res.status} from ${new URL(url).host}`)
    await wait(Math.max(Number(res.headers.get("retry-after")) * 1000 || 0, 1000 * 2 ** retry))
  }
}

function record(latest, micros, price, id) {
  if (!Number.isSafeInteger(micros) || !(price > 0 && Number.isFinite(price))) throw Error("Invalid BTC trade")
  const second = Math.floor(micros / 1e6)
  const old = latest.get(second)
  if (!old || old.micros < micros || (old.micros === micros && old.id < id)) {
    latest.set(second, { micros, price, id })
  }
}

async function sampleFile(date, latest) {
  const res = await request(`https://datasets.tardis.dev/v1/coinbase/trades/${date.replaceAll("-", "/")}/BTC-USD.csv.gz`)
  const input = Readable.fromWeb(res.body).pipe(createGunzip())
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const [venue, pair, micros, , id, , price] = line.split(",")
    if (venue === "coinbase" && pair === "BTC-USD") record(latest, Number(micros), Number(price), Number(id))
  }
  if (!latest.size) throw Error("Coinbase sample has no trades")
}

async function sampleInterval(start, latest) {
  let end = start + duration
  while (end > start) {
    const query = new URLSearchParams({ start, end, limit: 1000 })
    const res = await request("https://api.coinbase.com/api/v3/brokerage/market/products/BTC-USD/ticker?" + query)
    const { trades } = await res.json()
    if (!Array.isArray(trades)) throw Error("Missing Coinbase trades")
    let oldest = end
    for (const row of trades) {
      const second = Math.floor(Date.parse(row.time) / 1000)
      if (row.product_id !== "BTC-USD" || second < start || second >= end) throw Error("Unexpected trade range")
      const fraction = (row.time.match(/\.(\d+)/)?.[1] ?? "").padEnd(6, "0").slice(0, 6)
      record(latest, second * 1e6 + Number(fraction), Number(row.price), Number(row.trade_id))
      oldest = Math.min(oldest, second)
    }
    if (trades.length < 1000) return
    // Results are newest first. Even a truncated final second contains its
    // newest trade. The next page ends immediately before that second.
    if (oldest >= end) throw Error("Coinbase pagination stalled")
    end = oldest
  }
}

async function collect(start, closes) {
  const date = new Date(start * 1000).toISOString().slice(0, 10)
  const file = resolve(destination, date + ".json")
  try {
    const saved = JSON.parse(await readFile(file, "utf8"))
    if (saved.date !== date || !saved.windows.length) throw Error("Invalid day cache")
    return
  } catch (e) {
    if (e.code !== "ENOENT") throw e
  }
  const latest = new Map()
  const full = date.endsWith("-01")
  // One fixed rotating opening per three-hour block. Selection depends only
  // on the UTC date and block number, before any outcomes are observed.
  const origins = Array.from({ length: full ? 288 : 8 }, (_, block) => {
    const offset = (start / day * 17 + block * 13) % 36
    return start + (full ? block : block * 36 + offset) * duration
  })
  if (full) await sampleFile(date, latest)
  else for (const t of origins) await sampleInterval(t, latest)
  const windows = []
  let stale = 0
  let mismatch = 0
  for (const t of origins) {
    const prices = [closes.get(t)]
    let idle = 0
    let longest = 0
    for (let s = t; s < t + duration; s++) {
      const tick = latest.get(s)
      idle = tick ? 0 : idle + 1
      longest = Math.max(longest, idle)
      prices.push(tick?.price ?? prices.at(-1))
    }
    if (longest > 15) stale++
    else if (prices.some((p, i) => !Number.isFinite(p) || (i % 60 === 0 && p !== closes.get(t + i)))) mismatch++
    else windows.push([t, prices])
  }
  const data = { date, source: full ? "tardis-coinbase" : "coinbase", stale, mismatch, windows }
  if (!windows.length) throw Error(`No verified paths for ${date}, ${stale} stale, ${mismatch} inconsistent`)
  await writeFile(file + ".tmp", JSON.stringify(data))
  await rename(file + ".tmp", file)
  console.log(date, windows.length, "paths,", stale, "stale,", mismatch, "inconsistent,", attempts, "requests so far")
}

await mkdir(destination, { recursive: true })
const days = []
for (const name of ["2026-11-13", "2026-12-11"]) {
  const load = async file => JSON.parse(await readFile(resolve(root, name, file + ".json"), "utf8"))
  const { start, end } = await load("range")
  const closes = new Map((await load("btc-usd")).map(row => [row[0] + 60, row[4]]))
  for (let t = start; t < end; t += day) days.push([t, closes])
}
const fullDay = t => Number(new Date(t * 1000).getUTCDate() === 1)
days.sort(([a], [b]) => fullDay(b) - fullDay(a) || a - b)
async function worker() {
  while (days.length) await collect(...days.shift())
}
await Promise.all([worker(), worker(), worker()])
console.log("Completed", attempts, "public requests")
