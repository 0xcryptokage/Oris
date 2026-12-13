import { readFile, writeFile } from "node:fs/promises"

const stepSeconds = 15
const lagSeconds = 30
const steps = 20
const windowSeconds = stepSeconds * steps
const holdoutDays = 14 * 86_400

async function sampleArchive(date, holdout) {
  const root = new URL(`../data/forecast-backtest/${date}/`, import.meta.url)
  const read = async (path) => JSON.parse(await readFile(new URL(path, root), "utf8"))
  const [{ start, end }, poolHistory] = await Promise.all([read("range.json"), read("orca-cbbtc.json")])
  const pool = new Map(poolHistory)
  const rows = []
  for (let time = holdout ? end - holdoutDays : start; time + windowSeconds <= end; time += windowSeconds) {
    const cutoff = time - lagSeconds
    const opening = pool.get(time)
    const recent = pool.get(cutoff)
    const actual = Array.from({ length: steps }, (_, i) => pool.get(time + (i + 1) * stepSeconds))
    if ([opening, recent, ...actual].some((price) => !(price > 0))) continue
    const gap = 10_000 * Math.log(opening / recent)
    const targets = actual.map((price) => 10_000 * Math.log(price / opening))
    rows.push({ opening, gap, targets, actual })
  }
  return rows
}

const [training, testing] = await Promise.all([
  sampleArchive("2026-11-13", false),
  sampleArchive("2026-12-11", true),
])
if (training.length < 1_000 || testing.length < 1_000) throw new Error("Insufficient CoinGecko candle history")

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length
const center = mean(training.map((row) => row.gap))
const scale = Math.sqrt(mean(training.map((row) => (row.gap - center) ** 2))) || 1
const normalizedGap = (row) => (row.gap - center) / scale
const weights = Array.from({ length: steps }, (_, i) => ({
  intercept: mean(training.map((row) => row.targets[i])),
  // Ridge penalty on the slope only. The standardized input has unit variance.
  slope: mean(training.map((row) => normalizedGap(row) * row.targets[i])) / 1.25,
}))
const errors = testing.flatMap((row) => {
  const input = normalizedGap(row)
  return weights.map(({ intercept, slope }, i) => {
    const logReturn = (intercept + slope * input) / 10_000
    return Math.abs(row.opening * Math.exp(logReturn) - row.actual[i])
  })
})
const baseline = testing.flatMap((row) => row.actual.map((price) => Math.abs(price - row.opening)))
console.log(`CoinGecko holdout: ${testing.length} windows, $${mean(errors).toFixed(2)} model error, $${mean(baseline).toFixed(2)} flat baseline`)

await writeFile(
  new URL("../src/forecast/cbbtc-weights.json", import.meta.url),
  JSON.stringify({ stepSeconds, lagSeconds, center, scale, weights }, null, 2) + "\n",
)
