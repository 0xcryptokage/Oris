export type Point = { time: number; price: number; breakBefore?: boolean }
export type ForecastInputs = {
  validUntil: number
  candles: { endMs: number; close: number }[]
}
export type BitcoinHistory = { spot: Point | null; history: Point[] }
export type ForecastRound = {
  startsAt: number
  endsAt: number
  serverTime: number
  openingPrice: number | null
  forecast: { startsAt: number; knots: Point[] } | null
  winRate: number | null
}
export type ForecastBootstrap = {
  bitcoin: BitcoinHistory
  round: ForecastRound
}

export const historyDuration = 300_000
export const forecastDuration = 300_000
export const forecastStepDuration = 100
export const bitcoinQuoteTimeout = 15_000

export function readForecastInputs(value: ForecastInputs | null, now: number): ForecastInputs | null {
  if (!value || !Number.isSafeInteger(value.validUntil) || value.validUntil <= now) return null
  if (!Array.isArray(value.candles) || value.candles.length < 7) return null
  if (!value.candles.every((candle) => Number.isSafeInteger(candle?.endMs)
    && candle.endMs <= now && Number.isFinite(candle.close) && candle.close > 0)) return null
  return value
}

export function roundOpening(time: number) {
  return Math.floor(time / forecastDuration) * forecastDuration
}

export function sampleForecast(forecast: ForecastRound["forecast"] | undefined): Point[] | null {
  if (!forecast || forecast.knots.length < 2) return null
  const { startsAt, knots } = forecast
  const interval = knots[1].time - startsAt
  if (interval < forecastStepDuration || interval % forecastStepDuration !== 0
    || (knots.length - 1) * interval !== forecastDuration) return null
  if (!knots.every((point, index) => point.time === startsAt + index * interval
    && Number.isFinite(point.price) && point.price > 0)) return null

  const points = [knots[0]]
  for (let index = 1; index < knots.length; index++) {
    const start = knots[index - 1]
    const end = knots[index]
    const change = Math.log(end.price / start.price)
    for (let offset = forecastStepDuration; offset < interval; offset += forecastStepDuration) {
      points.push({ time: start.time + offset, price: start.price * Math.exp(change * offset / interval) })
    }
    points.push(end)
  }
  return points
}

export const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
export const tradeTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC", hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
})
