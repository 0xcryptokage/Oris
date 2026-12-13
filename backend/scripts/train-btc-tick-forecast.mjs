import { readFile, writeFile } from "node:fs/promises"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { createGunzip } from "node:zlib"

const stepMs = 100
const horizon = 3000
const daySteps = 864000
const lookbacksMs = [100, 500, 1000, 10000, 60000, 300000]
const trainingDate = "2026-11-01"
const testDate = "2026-12-01"

async function sampleDay(date, archive) {
  const poolFile = new URL(`../data/forecast-backtest/${archive}/orca-cbbtc.json`, import.meta.url)
  const pool = new Map(JSON.parse(await readFile(poolFile, "utf8")))
  const url = `https://datasets.tardis.dev/v1/coinbase/trades/${date.replaceAll("-", "/")}/BTC-USD.csv.gz`
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`Coinbase sample for ${date}: HTTP ${response.status}`)

  const start = Date.parse(`${date}T00:00:00Z`)
  const actual = new Float64Array(daySteps)
  const observed = new Float64Array(daySteps)
  const exchangeTimes = new Float64Array(daySteps)
  const observedTimes = new Float64Array(daySteps)
  const input = Readable.fromWeb(response.body).pipe(createGunzip())
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const [, , timestamp, localTimestamp, , , tradePrice] = line.split(",")
    const time = Number(timestamp)
    const received = Number(localTimestamp)
    const price = Number(tradePrice)
    if (!(time > 0 && received >= time && price > 0)) continue

    // Use exchange time to score outcomes and message arrival time for inputs.
    const exchangeSlot = Math.ceil((time - start * 1000) / (stepMs * 1000))
    const observedSlot = Math.ceil((received - start * 1000) / (stepMs * 1000))
    if (exchangeSlot >= 0 && exchangeSlot < daySteps && time >= exchangeTimes[exchangeSlot]) {
      exchangeTimes[exchangeSlot] = time
      actual[exchangeSlot] = price
    }
    if (observedSlot >= 0 && observedSlot < daySteps && time >= observedTimes[observedSlot]) {
      observedTimes[observedSlot] = time
      observed[observedSlot] = price
    }
  }

  let latestTime = 0
  let latestPrice = 0
  for (let i = 0; i < daySteps; i++) {
    if (i && !actual[i]) actual[i] = actual[i - 1]
    if (observedTimes[i] > 0 && observedTimes[i] >= latestTime) {
      latestTime = observedTimes[i]
      latestPrice = observed[i]
    }
    observed[i] = latestPrice
  }
  const rows = []
  for (let i = horizon; i + horizon < daySteps; i += horizon) {
    const opening = observed[i]
    const poolTime = (start + i * stepMs) / 1000 - 30
    const prices = lookbacksMs.map((ms) => observed[i - ms / stepMs])
    const previous = pool.get(poolTime - 60)
    const latest = pool.get(poolTime)
    if (!opening || !actual[i + horizon] || !latest || !previous || prices.some((price) => !price)) continue
    const features = [...prices.map((price) => 10_000 * Math.log(opening / price)), 10_000 * Math.log(latest / previous)]
    rows.push({ opening, features, actual: actual.subarray(i + 1, i + horizon + 1) })
  }
  if (rows.length < 250) throw new Error(`Insufficient trades and pool candles for ${date}`)
  return rows
}

function train(rows) {
  const centers = rows[0].features.map((_, i) => rows.reduce((sum, row) => sum + row.features[i], 0) / rows.length)
  const scales = centers.map((center, i) =>
    Math.sqrt(rows.reduce((sum, row) => sum + (row.features[i] - center) ** 2, 0) / rows.length) || 1,
  )
  const inputs = (row) => [1, ...row.features.map((value, i) => (value - centers[i]) / scales[i])]
  const width = centers.length + 1
  const matrix = Array.from({ length: width }, () => new Float64Array(width + horizon))
  for (const row of rows) {
    const features = inputs(row)
    const targets = row.actual.map((price) => 10_000 * Math.log(price / row.opening))
    for (let i = 0; i < width; i++) {
      for (let j = 0; j < width; j++) matrix[i][j] += features[i] * features[j]
      for (let j = 0; j < horizon; j++) matrix[i][width + j] += features[i] * targets[j]
    }
  }
  for (let i = 1; i < width; i++) matrix[i][i] += rows.length * 0.25
  for (let pivot = 0; pivot < width; pivot++) {
    const factor = matrix[pivot][pivot]
    for (let j = pivot; j < width + horizon; j++) matrix[pivot][j] /= factor
    for (let i = 0; i < width; i++) {
      if (i === pivot) continue
      const multiple = matrix[i][pivot]
      for (let j = pivot; j < width + horizon; j++) matrix[i][j] -= multiple * matrix[pivot][j]
    }
  }
  const weights = Array.from({ length: horizon }, (_, i) =>
    matrix.map((row) => Number(row[width + i].toFixed(9))),
  )
  return { trainingDate, lookbacksMs, centers, scales, weights }
}

const [training, holdout] = await Promise.all([
  sampleDay(trainingDate, "2026-11-13"),
  sampleDay(testDate, "2026-12-11"),
])
const model = train(training)
let error = 0
let baselineError = 0
for (const row of holdout) {
  const inputs = [1, ...row.features.map((value, i) => (value - model.centers[i]) / model.scales[i])]
  for (let i = 0; i < horizon; i++) {
    const logReturn = model.weights[i].reduce((sum, weight, j) => sum + weight * inputs[j], 0) / 10_000
    error += Math.abs(row.opening * Math.exp(logReturn) - row.actual[i])
    baselineError += Math.abs(row.opening - row.actual[i])
  }
}
const predictions = holdout.length * horizon
console.log(`Scored ${holdout.length} windows: model $${(error / predictions).toFixed(2)}, baseline $${(baselineError / predictions).toFixed(2)} across the path`)

const output = new URL("../data/forecast-backtest/2026-12-11/archived-btc-tick-weights.json", import.meta.url)
const { weights, ...metadata } = model
await writeFile(output, `{${JSON.stringify(metadata).slice(1, -1)},"weights":[\n${weights.map((row) => JSON.stringify(row)).join(",\n")}\n]}\n`)
