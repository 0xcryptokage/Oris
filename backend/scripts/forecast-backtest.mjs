import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const minute = 60
const day = 24 * 60 * minute
const horizon = 5
const trainingDays = 14
const orcaTransportLag = 30
const ridgePenalty = 0.05
const backend = fileURLToPath(new URL("../", import.meta.url))
const endDate = process.argv[2] ?? new Date().toISOString().slice(0, 10)
const includeOrderFlow = process.argv.includes("--order-flow")
const flowSources = includeOrderFlow ? [["orderFlow", 5], ["orderFlow30sLag", 30]] : []
const path = resolve(backend, "data", "forecast-backtest", endDate)
const read = async (file) => JSON.parse(await readFile(resolve(path, file), "utf8"))
const [{ start, end }, exchange, pool] = await Promise.all([
  read("range.json"), read("btc-usd.json"), read("orca-cbbtc.json"),
])
const holdout = start + trainingDays * day
const coinbaseByClose = new Map(exchange.map((row) => [row[0] + minute, row]))
const poolByClose = new Map(pool)
const swapHistory = includeOrderFlow ? await read("orca-swaps.json") : null
const flowBySecond = new Map(swapHistory?.seconds.map(([time, buy, sell]) => [time, { buy, sell }]))
const mean = (items) => items.reduce((total, item) => total + item, 0) / items.length
const date = (time) => new Date(time * 1_000).toISOString().slice(0, 10)

function indicators(candles) {
  let fast = candles[0][4]
  let slow = fast
  let atr = 0
  for (let index = 1; index < candles.length; index++) {
    const [, low, high, , close] = candles[index]
    const previous = candles[index - 1][4]
    const trueRange = Math.max(high - low, high - previous, previous - low)
    fast += (close - fast) * (2 / 6)
    slow += (close - slow) * (2 / 21)
    atr = index <= 14 ? atr + trueRange / 14 : (13 * atr + trueRange) / 14
  }

  let weighted = 0
  let volume = 0
  for (const [, low, high, , close, size] of candles.slice(-30)) {
    weighted += size * (high + low + close) / 3
    volume += size
  }

  const current = candles.at(-1)[4]
  if (!(volume > 0 && current > 0)) return null
  return [(fast - slow) / current * 10_000, (current - weighted / volume) / current * 10_000, atr / current * 10_000]
}

function readOrderFlow(time, lag) {
  const cutoff = time - lag
  let shortBuy = 0
  let shortSell = 0
  let minuteBuy = 0
  let minuteSell = 0
  for (let second = cutoff - minute; second < cutoff; second++) {
    const trade = flowBySecond.get(second)
    if (!trade) continue
    minuteBuy += trade.buy
    minuteSell += trade.sell
    if (second >= cutoff - 15) {
      shortBuy += trade.buy
      shortSell += trade.sell
    }
  }
  const imbalance = (buy, sell) => buy + sell > 0 ? (buy - sell) / (buy + sell) : 0
  return {
    features: [imbalance(shortBuy, shortSell), imbalance(minuteBuy, minuteSell)],
    hasVolume: minuteBuy + minuteSell > 0,
  }
}

function sampleWindow(time) {
  const candles = Array.from({ length: 61 }, (_, i) => coinbaseByClose.get(time - (60 - i) * minute))
  if (candles.some((item) => !item)) return null
  const features = indicators(candles)
  const recent = poolByClose.get(time - orcaTransportLag)
  const earlier = poolByClose.get(time - orcaTransportLag - horizon * minute)
  if (!features || !(recent > 0 && earlier > 0)) return null

  const actual = Array.from({ length: horizon }, (_, i) => coinbaseByClose.get(time + (i + 1) * minute)?.[4])
  if (actual.some((price) => !(price > 0))) return null
  const anchor = candles.at(-1)[4]
  const inputs = [...features, (recent / earlier - 1) * 10_000]
  const returns = actual.map((price) => (price / anchor - 1) * 10_000)
  const flow = Object.fromEntries(flowSources.map(([name, lag]) => [name, readOrderFlow(time, lag)]))
  return { time, anchor, actual, inputs, returns, flow }
}

const technicalInputs = (sample) => sample.inputs
const flowInputs = (name) => (sample) => [...sample.inputs, ...sample.flow[name].features]

function fitModel(training, selectInputs) {
  const trainingInputs = training.map(selectInputs)
  const centers = trainingInputs[0].map((_, i) => mean(trainingInputs.map((inputs) => inputs[i])))
  const scales = centers.map((center, i) => Math.sqrt(mean(trainingInputs.map((inputs) => (inputs[i] - center) ** 2))) || 1)
  const standardized = (inputs) => [1, ...inputs.map((value, i) => (value - centers[i]) / scales[i])]
  const width = centers.length + 1

  // Form the regularized normal equations with one column per forecast horizon.
  const equations = Array.from({ length: width }, () => Array(width + horizon).fill(0))
  for (const [i, { returns }] of training.entries()) {
    const features = standardized(trainingInputs[i])
    const values = [...features, ...returns]
    for (let row = 0; row < width; row++) {
      for (let col = 0; col < values.length; col++) equations[row][col] += features[row] * values[col]
    }
  }
  for (let i = 1; i < width; i++) equations[i][i] += training.length * ridgePenalty

  for (let pivot = 0; pivot < width; pivot++) {
    const row = equations[pivot]
    const divisor = row[pivot]
    if (Math.abs(divisor) < 1e-12) throw new Error("The technical indicators produced a singular fit")
    for (let col = pivot; col < row.length; col++) row[col] /= divisor
    for (let i = 0; i < width; i++) {
      if (i === pivot) continue
      const coefficient = equations[i][pivot]
      for (let col = pivot; col < row.length; col++) equations[i][col] -= coefficient * row[col]
    }
  }

  return (sample) => {
    const features = standardized(selectInputs(sample))
    return Array.from({ length: horizon }, (_, i) =>
      1 + features.reduce((total, feature, j) => total + feature * equations[j][width + i], 0) / 10_000,
    )
  }
}

function replayCurrent(samples) {
  const result = spawnSync(resolve(backend, "target", "debug", "examples", "forecast_replay"), [], {
    input: JSON.stringify({ candles: pool, origins: samples.map(({ time }) => time) }),
    maxBuffer: 12_000_000,
    encoding: "utf8",
  })
  if (result.error || result.status !== 0) throw new Error(result.error?.message ?? result.stderr)
  return JSON.parse(result.stdout)
}

function score(rows, model) {
  const errors = rows.map(({ actual, [model]: predicted }) =>
    actual.map((price, i) => Math.abs(predicted[i] - price)),
  )
  const directional = rows.filter(({ actual, anchor }) => actual.at(-1) !== anchor)
  return {
    maeUsdByMinute: Array.from({ length: horizon }, (_, i) => mean(errors.map((path) => path[i]))),
    fiveMinuteDirectionRate: model === "flat" ? null : mean(directional.map(({ actual, anchor, [model]: predicted }) =>
      Number(Math.sign(actual.at(-1) - anchor) === Math.sign(predicted.at(-1) - anchor)),
    )),
  }
}

function pairedDayInterval(groups, candidate, benchmark) {
  const dayDeltas = groups.map((rows) => ({
    count: rows.length,
    sum: rows.reduce((total, row) => {
      const actual = row.actual.at(-1)
      return total + Math.abs(row[candidate].at(-1) - actual) - Math.abs(row[benchmark].at(-1) - actual)
    }, 0),
  }))
  let seed = 250_491
  const resampledDeltas = Array.from({ length: 10_000 }, () => {
    let total = 0
    let count = 0
    for (let i = 0; i < dayDeltas.length; i++) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
      const sample = dayDeltas[Math.floor(seed / 2 ** 32 * dayDeltas.length)]
      total += sample.sum
      count += sample.count
    }
    return total / count
  }).sort((a, b) => a - b)
  return [resampledDeltas[250], resampledDeltas[9749]]
}

const samples = []
for (let time = start; time + horizon * minute <= end; time += horizon * minute) {
  const sample = sampleWindow(time)
  if (sample) samples.push(sample)
}

const test = samples.filter((sample) => sample.time >= holdout)
const replay = replayCurrent(test)
let missingCurrent = 0
const models = ["flat", "technical", "analogue", "analogueNoLag", "analogue60sLag", ...flowSources.map(([name]) => name)]
const candidate = includeOrderFlow ? "orderFlow" : "technical"
const benchmarks = includeOrderFlow ? ["flat", "technical", "analogue"] : ["flat", "analogue"]
const groups = []

for (let fold = holdout; fold < end; fold += day) {
  const training = samples.filter(({ time }) => time >= fold - trainingDays * day && time + horizon * minute <= fold)
  const nextDay = test.flatMap((sample, i) => sample.time >= fold && sample.time < fold + day ? [{ sample, matches: replay[i] }] : [])
  if (training.length < 1_000 || nextDay.length < 100) throw new Error(`Insufficient candle coverage for ${date(fold)}`)
  const predict = fitModel(training, technicalInputs)
  const flowFits = flowSources.map(([name]) => [name, fitModel(training, flowInputs(name))])
  const confirmed = nextDay.flatMap(({ sample, matches }) => {
    const [instant, normal, delayed] = matches
    if (!instant || !normal || !delayed) {
      missingCurrent++
      return []
    }
    const atPrice = (multipliers) => multipliers.map((value) => value * sample.anchor)
    return [{
      ...sample, flat: Array(horizon).fill(sample.anchor), technical: atPrice(predict(sample)),
      analogue: atPrice(normal.analogue),
      analogueNoLag: atPrice(instant.analogue),
      analogue60sLag: atPrice(delayed.analogue),
      ranges: [instant, normal, delayed].map(({ range }) =>
        range.map(([low, high]) => [sample.anchor * low, sample.anchor * high]),
      ),
      ...Object.fromEntries(flowFits.map(([name, fit]) => [name, atPrice(fit(sample))])),
    }]
  })
  if (confirmed.length === 0) throw new Error(`No usable comparison windows for ${date(fold)}`)
  groups.push(confirmed)
}

const rows = groups.flat()
const readScores = (dataset) => Object.fromEntries(models.map((model) => [model, score(dataset, model)]))
const totals = readScores(rows)
const weeks = [groups.slice(0, 7), groups.slice(7, 14)].map((week) => readScores(week.flat()))
const intervals = Object.fromEntries(benchmarks.map((name) =>
  [`${candidate}Minus${name[0].toUpperCase()}${name.slice(1)}`, pairedDayInterval(groups, candidate, name)],
))
const winsBothWeeks = weeks.every((week) =>
  benchmarks.every((name) => week[candidate].maeUsdByMinute.at(-1) < week[name].maeUsdByMinute.at(-1)),
)
const passes = winsBothWeeks && Object.values(intervals).every(([, high]) => high < 0)
const forecastRange = Object.fromEntries([0, 30, 60].map((lag, index) => [
  `${lag}sLag`,
  Array.from({ length: horizon }, (_, minuteIndex) => {
    const samples = rows.map((row) => ({
      actual: row.actual[minuteIndex],
      bounds: row.ranges[index][minuteIndex],
    }))
    return {
      minute: minuteIndex + 1,
      coverage: mean(samples.map(({ actual, bounds: [low, high] }) => Number(actual >= low && actual <= high))),
      meanWidthUsd: mean(samples.map(({ bounds: [low, high] }) => high - low)),
    }
  }),
]))

console.log(JSON.stringify({
  trainingStarts: date(start), testStarts: date(holdout), dataEnds: date(end),
  expectedTestWindows: (end - holdout) / (horizon * minute),
  matchedWindows: rows.length, missingFeatureOrTarget: (end - holdout) / (horizon * minute) - test.length,
  missingComparisonWindows: missingCurrent, totals, forecastRange, weeks, differenceUsd95PercentIntervals: intervals, winsBothWeeks, passes,
  ...(swapHistory && {
    swapHistory: { requests: swapHistory.requests, swaps: swapHistory.swaps },
    windowsWithSwapVolume: Object.fromEntries(flowSources.map(([name]) =>
      [name, rows.filter((row) => row.flow[name].hasVolume).length],
    )),
  }),
}, null, 2))
