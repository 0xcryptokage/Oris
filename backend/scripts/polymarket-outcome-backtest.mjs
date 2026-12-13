import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { averageCutoffs, calibrate, candleStep as step, mean, probability, readPriceGap } from "./polymarket-price-gap.mjs"

const backend = fileURLToPath(new URL("../", import.meta.url))
const endDate = process.argv[2] ?? new Date().toISOString().slice(0, 10)
const directory = resolve(backend, "data", "forecast-backtest", endDate)
const read = async (name) => JSON.parse(await readFile(resolve(directory, name), "utf8"))
const [pool, settlements] = await Promise.all([read("orca-cbbtc.json"), read("polymarket-settlements.json")])
const candles = new Map(pool)
const roundLength = 300
const day = 86_400
const checkpointSeconds = [180, 60, 30, 15]
const publicationDelay = [15, 30, 60]
const iso = (seconds) => new Date(seconds * 1_000).toISOString()

function normalCdf(value) {
  // Standard normal CDF via the Abramowitz-Stegun approximation of erf.
  const x = Math.abs(value) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * x)
  const error = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-x * x)
  return 0.5 + 0.5 * Math.sign(value) * error
}

function predict(round, secondsLeft, lag) {
  const end = round.time + roundLength
  const available = end - secondsLeft - lag
  const priceGap = readPriceGap(candles, round.time, available)
  const preceding = Array.from({ length: 21 }, (_, i) => candles.get(available - (20 - i) * step))
  if (!priceGap || !preceding.every((price) => price > 0)) return null
  const { last: latest, average, gap } = priceGap
  const poolToSettlement = round.openingPrice / average
  const closing = averageCutoffs(end)
  const knownOrLatest = closing.map((time) => time <= available ? candles.get(time) : latest)
  if (!knownOrLatest.every((price) => price > 0)) return null

  const estimatedClosing = poolToSettlement * mean(knownOrLatest)
  const changes = preceding.slice(1).map((price, i) => (price / preceding[i] - 1) ** 2)
  const volatility = Math.max(Math.sqrt(mean(changes)), 0.00005)
  let varianceWeight = 0
  for (let time = available + step; time <= end; time += step) {
    const weight = closing.filter((cutoff) => cutoff >= time).length / closing.length
    varianceWeight += weight ** 2
  }
  const sigma = poolToSettlement * latest * volatility * Math.sqrt(varianceWeight)

  const normalizedGap = (estimatedClosing - round.openingPrice) / sigma
  return {
    time: round.time,
    normalizedGap,
    latestGap: gap,
    upProbability: normalCdf(normalizedGap),
    priceOnlyUp: poolToSettlement * latest >= round.openingPrice,
    actualUp: round.up,
  }
}

function measure(rows) {
  return {
    rounds: rows.length,
    accuracy: mean(rows.map(({ upProbability, actualUp }) => Number((upProbability >= 0.5) === Boolean(actualUp)))),
    latestPriceAccuracy: mean(rows.map(({ priceOnlyUp, actualUp }) => Number(priceOnlyUp === Boolean(actualUp)))),
    brier: mean(rows.map(({ upProbability, actualUp }) => (upProbability - actualUp) ** 2)),
    highConfidence: rows.filter(({ upProbability }) => upProbability >= 0.9 || upProbability <= 0.1).length,
  }
}

const current = settlements.filter(({ currentRules }) => currentRules)
if (!current.length) throw new Error("No settled rounds with the explicit 60-second comparison rule")
const holdout = Math.floor((current.at(-1).time + roundLength) / day) * day - 4 * day
const results = checkpointSeconds.flatMap((secondsLeft) => {
  // Require common data coverage across every timestamp assumption at a checkpoint.
  const rounds = current
    .map((round) => publicationDelay.map((lag) => predict(round, secondsLeft, lag)))
    .filter((predictions) => predictions.every(Boolean))
  if (!rounds.length) throw new Error(`No eligible rounds for the ${secondsLeft}s checkpoint`)
  return publicationDelay.map((lag, i) => ({ secondsLeft, lag, ...measure(rounds.map((predictions) => predictions[i])) }))
})

const calibrated = publicationDelay.flatMap((lag) => checkpointSeconds.map((secondsLeft) => {
  const rows = current.map((round) => predict(round, secondsLeft, lag)).filter(Boolean)
  const training = rows.filter(({ time }) => time + roundLength <= holdout - 900)
  const test = rows.filter(({ time }) => time >= holdout)
  if (training.length < 200 || test.length === 0) throw new Error("Insufficient data for chronological calibration")
  const score = (field) => {
    const model = calibrate(training, field)
    return measure(test.map((row) => ({ ...row, upProbability: probability(model, row[field]) })))
  }
  return { secondsLeft, lag, training: training.length, raw: measure(test), calibrated: score("normalizedGap"), distanceOnly: score("latestGap") }
}))

console.log(JSON.stringify({
  downloaded: settlements.length,
  currentRuleRounds: current.length,
  starting: iso(current[0].time),
  ending: iso(current.at(-1).time + roundLength),
  actualUp: mean(current.map((round) => round.up)),
  fiftyFiftyBrier: 0.25,
  results,
  calibrationHoldoutFrom: iso(holdout),
  calibration: calibrated,
}, null, 2))
