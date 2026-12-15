import { forecastDuration, forecastStepDuration, historyDuration, type Point } from "./forecast-data"

export const plotLeft = 4
export const plotRight = 76
export const plotTop = 12
export const plotBottom = 27

const second = 1_000
const minute = 60_000
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit" })
const secondClock = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", second: "2-digit" })
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })
const cents = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })

export type Bounds = { low: number; high: number }
export type Palette = { price: string; forecast: string; area: string; grid: string; text: string; surface: string }
export const chartScales = {
  "1s": { past: 8 * second, future: 4 * second, inspect: second },
  "5m": { past: historyDuration, future: forecastDuration, inspect: 15 * second },
}
export type ChartScale = keyof typeof chartScales

export function findPriceBounds(observed: Point[], predicted: Point[], spot: Point, scale: ChartScale): Bounds {
  let low = spot.price
  let high = spot.price
  for (const points of [observed, predicted]) {
    for (const point of points) {
      low = Math.min(low, point.price)
      high = Math.max(high, point.price)
    }
  }
  const padding = Math.max(scale === "1s" ? 0.2 : 8, (high - low) * 0.12)
  return { low: low - padding, high: high + padding }
}

export function visiblePrices(points: Point[], start: number, end: number) {
  function indexAt(time: number) {
    let low = 0
    let high = points.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (points[middle].time < time) low = middle + 1
      else high = middle
    }
    return low
  }

  function atEdge(time: number, index: number): Point | null {
    const next = points[index]
    if (next?.time === time) return next
    if (!next || index === 0 || next.breakBefore) return null
    const previous = points[index - 1]
    const fraction = (time - previous.time) / (next.time - previous.time)
    return { time, price: previous.price + (next.price - previous.price) * fraction }
  }

  const first = indexAt(start)
  const last = indexAt(end)
  const visible = points.slice(first, last)
  if (visible[0]?.time !== start) {
    const opening = atEdge(start, first)
    if (opening) visible.unshift(opening)
  }
  const closing = atEdge(end, last)
  if (closing) visible.push(closing)
  return visible
}

function traceForecast(
  context: CanvasRenderingContext2D,
  predicted: Point[],
  step: number,
  start: number,
  end: number,
  x: (time: number) => number,
  y: (price: number) => number,
) {
  const opening = predicted[0]
  const lastIndex = predicted.length - 1
  if (end < opening.time || start > predicted[lastIndex].time) return
  const knotDuration = step * forecastStepDuration
  const firstIndex = Math.max(0, (Math.floor((start - opening.time) / knotDuration) - 2) * step)
  const lastVisibleIndex = Math.min(lastIndex, (Math.ceil((end - opening.time) / knotDuration) + 2) * step)
  const knots: Point[] = []
  const radius = Math.floor(step / 2)
  for (let index = firstIndex; index < lastVisibleIndex; index += step) {
    if (index === 0) {
      knots.push(opening)
      continue
    }
    const first = Math.max(0, index - radius)
    const end = Math.min(lastIndex, index + radius)
    let sum = 0
    for (let sample = first; sample <= end; sample++) sum += predicted[sample].price
    knots.push({ time: predicted[index].time, price: sum / (end - first + 1) })
  }
  const endPoint = predicted[lastVisibleIndex]
  knots.push(endPoint)

  context.moveTo(x(knots[0].time), y(knots[0].price))
  for (let index = 1; index < knots.length - 1; index++) {
    const point = knots[index]
    const next = knots[index + 1]
    context.quadraticCurveTo(
      x(point.time), y(point.price),
      x((point.time + next.time) / 2), y((point.price + next.price) / 2),
    )
  }
  context.lineTo(x(endPoint.time), y(endPoint.price))
}

export function drawBitcoinForecast(context: CanvasRenderingContext2D, {
  width, height, time, bounds, observed, predicted, tip, selection, palette, scale, holdPrice,
}: {
  width: number
  height: number
  time: number
  bounds: Bounds
  observed: Point[]
  predicted: Point[]
  tip: Point
  selection: number | null
  palette: Palette
  scale: ChartScale
  holdPrice: boolean
}) {
  const { past, future } = chartScales[scale]
  const start = time - past
  const end = time + future
  const visibleDuration = past + future
  const right = width - plotRight
  const bottom = height - plotBottom
  const plotWidth = right - plotLeft
  if (plotWidth <= 0 || bottom <= plotTop) return null
  const x = (value: number) => plotLeft + (value - start) * plotWidth / visibleDuration
  const y = (value: number) => bottom - (value - bounds.low) * (bottom - plotTop) / (bounds.high - bounds.low)

  context.clearRect(0, 0, width, height)
  context.font = '11px "Sora", Arial, sans-serif'
  context.textBaseline = "middle"
  context.fillStyle = palette.text
  context.textAlign = "left"
  const approximateInterval = (bounds.high - bounds.low) / 5
  const magnitude = 10 ** Math.floor(Math.log10(approximateInterval))
  const priceInterval = scale === "1s"
    ? ([1, 2, 5, 10].find((step) => step * magnitude >= approximateInterval) ?? 10) * magnitude
    : 5 * Math.ceil((bounds.high - bounds.low) / 25)
  const priceFormat = priceInterval < 1 ? cents : dollars
  for (let value = Math.ceil(bounds.low / priceInterval) * priceInterval; value <= bounds.high; value += priceInterval) {
    const lineY = y(value)
    context.strokeStyle = palette.grid
    context.lineWidth = 1
    context.beginPath()
    context.moveTo(plotLeft, lineY)
    context.lineTo(right, lineY)
    context.stroke()
    context.fillText(priceFormat.format(value), right + 9, lineY)
  }

  context.textAlign = "center"
  const timeInterval = scale === "1s" ? second : (width < 520 ? 3 : 2) * minute
  const compactTime = scale === "1s" && width < 520
  const labelStep = Math.ceil((compactTime ? 42 : 70) * visibleDuration / (plotWidth * timeInterval))
  const edgePadding = compactTime ? 18 : 22
  const timeFormat = scale === "1s" ? secondClock : clock
  for (let tick = Math.ceil(start / timeInterval) * timeInterval; tick < end; tick += timeInterval) {
    const position = x(tick)
    if (scale === "1s") {
      context.beginPath()
      context.moveTo(position, plotTop)
      context.lineTo(position, bottom)
      context.strokeStyle = palette.grid
      context.globalAlpha = 0.6
      context.stroke()
      context.globalAlpha = 1
    }
    if (tick / timeInterval % labelStep !== 0) continue
    if (position - plotLeft < edgePadding || right - position < edgePadding
      || Math.abs(position - x(time)) < (compactTime ? 27 : 40)) continue
    const label = timeFormat.format(tick)
    context.fillText(compactTime ? label.slice(3) : label, position, height - 10)
  }
  context.fillText("Now", x(time), height - 10)

  context.save()
  context.beginPath()
  context.rect(plotLeft, plotTop, plotWidth, bottom - plotTop)
  context.clip()

  const opening = predicted[0]
  context.strokeStyle = palette.grid
  context.beginPath()
  context.moveTo(x(time), plotTop)
  context.lineTo(x(time), bottom)
  context.stroke()

  const actual = new Path2D()
  const area = new Path2D()
  let startX: number | undefined
  let previousX = 0

  function closeArea() {
    if (startX === undefined) return
    area.lineTo(previousX, bottom)
    area.lineTo(startX, bottom)
    area.closePath()
  }

  function append(pointX: number, pointY: number, breakBefore?: boolean) {
    if (startX === undefined || breakBefore) {
      closeArea()
      startX = pointX
      area.moveTo(pointX, pointY)
      actual.moveTo(pointX, pointY)
    } else {
      area.lineTo(pointX, pointY)
      actual.lineTo(pointX, pointY)
    }
    previousX = pointX
  }

  for (const point of observed) {
    if (point.time >= tip.time) break
    append(x(point.time), y(point.price), point.breakBefore)
  }
  const tipY = y(tip.price)
  append(x(tip.time), tipY, tip.breakBefore)
  const endX = x(holdPrice ? Math.max(tip.time, time) : tip.time)
  if (holdPrice) append(endX, tipY)
  closeArea()

  const fill = context.createLinearGradient(0, plotTop, 0, bottom)
  fill.addColorStop(0, palette.area)
  fill.addColorStop(1, "transparent")
  context.fillStyle = fill
  context.fill(area)
  context.strokeStyle = palette.price
  context.lineWidth = 2.4
  context.lineJoin = "round"
  context.lineCap = "round"
  context.stroke(actual)

  if (opening) {
    context.beginPath()
    const stride = Math.max(3, Math.ceil(7 * visibleDuration / (plotWidth * forecastStepDuration)))
    traceForecast(context, predicted, stride, start, end, x, y)
    context.setLineDash([6, 5])
    context.strokeStyle = palette.forecast
    context.stroke()
    context.setLineDash([])
  }

  context.beginPath()
  context.arc(endX, tipY, 4.5, 0, 2 * Math.PI)
  context.fillStyle = palette.price
  context.strokeStyle = palette.surface
  context.lineWidth = 2
  context.fill()
  context.stroke()

  if (selection !== null) {
    context.beginPath()
    context.moveTo(x(selection), plotTop)
    context.lineTo(x(selection), bottom)
    context.lineWidth = 1
    context.setLineDash([3, 4])
    context.strokeStyle = palette.text
    context.stroke()
  }
  context.restore()
  return endX >= plotLeft && endX <= right && tipY >= plotTop && tipY <= bottom
    ? { x: endX, y: tipY }
    : null
}
