import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as wait } from "node:timers/promises"

const backend = fileURLToPath(new URL("../", import.meta.url))
const endDate = process.argv[2] ?? new Date().toISOString().slice(0, 10)
const directionsOnly = process.argv.includes("--directions")
const directory = resolve(backend, "data", "forecast-backtest", endDate)
const { start, end } = JSON.parse(await readFile(resolve(directory, "range.json"), "utf8"))
const day = 86_400
const roundLength = 300
const requestSize = 100
const source = "https://gamma-api.polymarket.com/events"
const iso = (seconds) => new Date(seconds * 1_000).toISOString()

async function downloadDay(left) {
  const records = []
  for (let offset = 0; ; offset += requestSize) {
    const query = new URLSearchParams({
      series_id: "10684", closed: "true", order: "endDate", ascending: "true",
      end_date_min: iso(left + roundLength), end_date_max: iso(left + day),
      limit: String(requestSize), offset: String(offset),
    })
    let page
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fetch(`${source}?${query}`, { signal: AbortSignal.timeout(15_000) })
      if (response.ok) {
        page = await response.json()
        break
      }
      if (response.status < 500 && response.status !== 429) throw new Error(`Polymarket returned HTTP ${response.status}`)
      await wait(500 * 2 ** attempt)
    }
    if (!Array.isArray(page)) throw new Error("Polymarket responded without a page of events")

    for (const event of page) {
      const match = /^btc-updown-5m-(\d+)$/.exec(event.slug)
      if (!match) continue
      const time = Number(match[1])
      if (time < left || time >= left + day || Date.parse(event.startTime) !== time * 1_000
          || Date.parse(event.endDate) !== (time + roundLength) * 1_000) continue
      const market = event.markets?.find((item) => item.slug === event.slug)
      const rule = market?.description ?? ""
      if (!event.closed || !market?.closed || time % roundLength !== 0) continue

      const outcomes = JSON.parse(market.outcomes)
      const prices = JSON.parse(market.outcomePrices).map(Number)
      const upIndex = outcomes.indexOf("Up")
      const downIndex = outcomes.indexOf("Down")
      const up = prices[upIndex]
      const down = prices[downIndex]
      if (outcomes.length !== 2 || prices.length !== 2) continue
      if (!((up === 1 && down === 0) || (up === 0 && down === 1))) continue
      if (directionsOnly) {
        records.push({ time, up })
        continue
      }
      if (!rule.includes("btc-usd-twap-60s-streams")) continue
      const openingPrice = event.eventMetadata?.priceToBeat
      const closingPrice = event.eventMetadata?.finalPrice
      if (!([openingPrice, closingPrice].every((value) => Number.isFinite(value) && value > 0))) continue
      if ((closingPrice >= openingPrice) !== (up === 1)) continue
      records.push({
        time, openingPrice, closingPrice, up,
        currentRules: rule.includes("60-second time-weighted average price") && rule.includes("60-second TWAP at the beginning"),
      })
    }

    if (page.length < requestSize) break
    if (offset + page.length >= 400) throw new Error(`Unexpected number of five-minute events for ${iso(left)}`)
  }
  return records
}

const records = []
for (let left = start; left < end; left += 4 * day) {
  const origins = Array.from({ length: Math.min(4, (end - left) / day) }, (_, i) => left + i * day)
  const batch = await Promise.all(origins.map(downloadDay))
  records.push(...batch.flat())
  console.log(`${iso(origins.at(-1))}: ${records.length} verified settlements`)
}
records.sort((a, b) => a.time - b.time)
if (new Set(records.map(({ time }) => time)).size !== records.length) throw new Error("Duplicate Polymarket rounds")
if (directionsOnly) {
  await writeFile(resolve(directory, "polymarket-directions.json"), JSON.stringify(records))
  console.log(`Wrote ${records.length} resolved Up/Down results`)
} else {
  await writeFile(resolve(directory, "polymarket-settlements.json"), JSON.stringify(records))
  console.log(`Wrote ${records.length} settlements, including ${records.filter(({ currentRules }) => currentRules).length} with the explicit 60-second rule.`)
}
