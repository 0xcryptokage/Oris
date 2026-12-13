export const candleStep = 15
export const averageCutoffs = (time) => [time - 45, time - 30, time - 15, time]
export const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length

export function readPriceGap(candles, start, available) {
  const last = candles.get(available)
  const opening = averageCutoffs(start).map((time) => candles.get(time))
  if (!(last > 0) || !opening.every((price) => price > 0)) return null
  const average = mean(opening)
  return { last, average, gap: (last / average - 1) * 500 }
}

const feature = (value) => Math.max(-8, Math.min(8, value))
export const probability = ({ intercept, slope }, value) => 1 / (1 + Math.exp(-(intercept + slope * feature(value))))

export function calibrate(rows, field) {
  let intercept = 0
  let slope = 0

  for (let i = 0; i < 16; i++) {
    let interceptError = intercept
    let slopeError = slope
    let interceptWeight = 1
    let jointWeight = 0
    let slopeWeight = 1
    for (const row of rows) {
      const input = feature(row[field])
      const estimate = probability({ intercept, slope }, input)
      const error = estimate - row.actualUp
      const weight = estimate * (1 - estimate)
      interceptError += error
      slopeError += error * input
      interceptWeight += weight
      jointWeight += weight * input
      slopeWeight += weight * input ** 2
    }
    const determinant = interceptWeight * slopeWeight - jointWeight ** 2
    intercept -= (slopeWeight * interceptError - jointWeight * slopeError) / determinant
    slope -= (interceptWeight * slopeError - jointWeight * interceptError) / determinant
  }
  return { intercept, slope }
}
