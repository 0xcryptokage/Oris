// Historical ridge baseline for offline comparisons. Live calls come from /forecast/window.
import model from "../src/forecast/cbbtc-weights.json" with { type: "json" }
import { forecastDuration, forecastStepDuration } from "../../frontend/lib/forecast-data.ts"

export function lockForecast(anchor, poolSwap, inputs) {
  const recent = inputs.candles.findLast((candle) => candle.endMs <= anchor.time - model.lagSeconds * 1_000)
  if (!recent || poolSwap.time > anchor.time) return null
  const gap = 10_000 * Math.log(poolSwap.price / recent.close)
  const standardized = (gap - model.center) / model.scale
  const logReturns = [0, ...model.weights.map(({ intercept, slope }) => (intercept + slope * standardized) / 10_000)]
  const horizonMs = model.stepSeconds * 1_000

  return [anchor, ...Array.from({ length: forecastDuration / forecastStepDuration }, (_, index) => {
    const offset = (index + 1) * forecastStepDuration
    const left = Math.floor(offset / horizonMs)
    const right = Math.ceil(offset / horizonMs)
    const blend = offset / horizonMs - left
    const logReturn = logReturns[left] + (logReturns[right] - logReturns[left]) * blend
    return { time: anchor.time + offset, price: anchor.price * Math.exp(logReturn) }
  })]
}
