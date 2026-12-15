"use client"

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import { chartScales, drawBitcoinForecast, findPriceBounds, plotBottom, plotLeft, plotRight, plotTop, visiblePrices, type ChartScale, type Palette } from "../lib/bitcoin-forecast-plot"
import { forecastDuration, forecastStepDuration, tradeTime, usd, type Point } from "../lib/forecast-data"

type ChartData = { history: Point[]; spot: Point; projection: Point[] | null; holdPrice: boolean }
type Selection = { time: number; x: number }

const tipDuration = 160

function interpolate(from: Point, to: Point, fraction: number): Point {
  return {
    time: from.time + (to.time - from.time) * fraction,
    price: from.price + (to.price - from.price) * fraction,
  }
}

function forecastAt(points: Point[] | null, time: number) {
  if (!points?.length) return null
  const elapsed = time - points[0].time
  if (elapsed < 0 || elapsed > forecastDuration) return null
  return points[Math.round(elapsed / forecastStepDuration)]
}

export function BitcoinForecastChart({ history, spot, projection, holdPrice }: Omit<ChartData, "spot"> & { spot: Point | null }) {
  if (!spot) return <p className="forecast-waiting" role="status">Waiting for BTC/USD trades…</p>
  return <LivePlot history={history} spot={spot} projection={projection} holdPrice={holdPrice} />
}

function LivePlot({ history, spot, projection, holdPrice }: ChartData) {
  const [scale, setScale] = useState<ChartScale>("5m")
  const observed = useMemo(() => {
    const opening = projection?.[0]
    if (!opening || opening.time > spot.time || history.some((point) => point.time === opening.time && point.price === opening.price)) return history
    const index = history.findIndex((point) => point.time >= opening.time)
    if (index < 0) return [...history, opening]
    const anchor = history[index].breakBefore ? { ...opening, breakBefore: true } : opening
    return [...history.slice(0, index), anchor, ...history.slice(index)]
  }, [history, projection, spot.time])
  const bounds = useMemo(() => scale === "5m"
    ? findPriceBounds(observed, projection ?? [], spot, scale)
    : findPriceBounds([], [], spot, scale),
  [observed, projection, scale, spot])
  const [selection, setSelection] = useState<Selection | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const livePrice = useRef<HTMLSpanElement>(null)
  const plot = useRef({ observed, spot, projection, bounds, selection, scale, holdPrice })
  const displayedTime = useRef(spot.time)

  useLayoutEffect(() => {
    plot.current = { observed, spot, projection, bounds, selection, scale, holdPrice }
  }, [observed, spot, projection, bounds, selection, scale, holdPrice])

  useEffect(() => {
    const node = canvas.current
    const context = node?.getContext("2d")
    const badge = livePrice.current
    if (!node || !context || !badge) return
    const style = getComputedStyle(node)
    const color = (name: string) => style.getPropertyValue(name).trim()
    const palette: Palette = {
      price: color("--oris-plum"),
      forecast: color("--oris-poppy"),
      area: color("--btc-chart-area"),
      grid: color("--btc-chart-grid"),
      text: color("--btc-muted"),
      surface: color("--oris-card"),
    }
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)")
    let width = 0
    let height = 0
    let badgeWidth = 0
    let badgeHeight = 0
    let badgeBelow = false
    let lastDraw = 0
    const resize = new ResizeObserver((entries) => {
      for (const { target, contentRect } of entries) {
        if (target === badge) {
          badgeWidth = badge.offsetWidth
          badgeHeight = badge.offsetHeight
        } else {
          const ratio = Math.min(window.devicePixelRatio || 1, 2)
          width = contentRect.width
          height = contentRect.height
          node.width = Math.round(width * ratio)
          node.height = Math.round(height * ratio)
          context.setTransform(ratio, 0, 0, ratio, 0, 0)
          lastDraw = 0
        }
      }
    })
    resize.observe(node)
    resize.observe(badge)

    let tip = plot.current.spot
    let from = tip
    let to = tip
    let tipStart = 0
    let bounds = plot.current.bounds
    let previousScale = plot.current.scale
    let frame = 0

    const draw = (frameTime: number) => {
      frame = requestAnimationFrame(draw)
      if (!width || !height) return
      if (motion.matches && frameTime - lastDraw < 250) return
      const data = plot.current
      if (data.spot.time !== to.time || data.spot.price !== to.price) {
        to = data.spot
        from = to.breakBefore ? to : tip
        tipStart = frameTime
      }
      const elapsed = Math.min(1, (frameTime - tipStart) / tipDuration)
      tip = motion.matches || to.breakBefore || elapsed === 1 ? to : interpolate(from, to, 1 - (1 - elapsed) ** 3)

      const time = Date.now()
      const { past, future } = chartScales[data.scale]
      const zoomed = data.scale === "1s"
      const observed = zoomed ? visiblePrices(data.observed, time - past, time) : data.observed
      const forecast = data.projection ?? []
      const target = zoomed
        ? findPriceBounds(observed, visiblePrices(forecast, time - past, time + future), data.spot, data.scale)
        : data.bounds
      const adjustment = motion.matches || !lastDraw || previousScale !== data.scale ? 1 : 1 - Math.exp(-(frameTime - lastDraw) / 150)
      bounds = {
        low: bounds.low + (target.low - bounds.low) * adjustment,
        high: bounds.high + (target.high - bounds.high) * adjustment,
      }
      lastDraw = frameTime
      previousScale = data.scale
      displayedTime.current = time
      const point = drawBitcoinForecast(context, {
        width, height, time, bounds, tip, palette, observed, predicted: forecast,
        selection: data.selection?.time ?? null, scale: data.scale, holdPrice: data.holdPrice,
      })
      if (point && badgeWidth) {
        const left = Math.max(plotLeft, Math.min(point.x - badgeWidth / 2, width - plotRight - badgeWidth))
        // Keep the price on the side away from the forecast. Ignore tiny crossings
        // inside the gap around the dot so the label stays still on near-equal ticks.
        const gap = 8
        const space = badgeHeight + gap + 2
        const projected = forecastAt(data.projection, data.holdPrice ? Math.max(tip.time, time) : tip.time)
        const threshold = gap * (bounds.high - bounds.low) / (height - plotTop - plotBottom)
        if (point.y < space) badgeBelow = true
        else if (height - plotBottom - point.y < space || !projected) badgeBelow = false
        else if (Math.abs(projected.price - tip.price) > threshold) badgeBelow = projected.price > tip.price
        const top = badgeBelow ? point.y + gap : point.y - badgeHeight - gap
        badge.style.transform = `translate3d(${left}px, ${top}px, 0)`
        badge.style.visibility = "visible"
      } else {
        badge.style.visibility = "hidden"
      }
    }

    frame = requestAnimationFrame(draw)
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
    }
  }, [])

  function movePointer(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    const x = event.clientX - rect.left
    const fraction = (x - plotLeft) / (rect.width - plotLeft - plotRight)
    const { past, future } = chartScales[scale]
    setSelection(fraction >= 0 && fraction <= 1 ? {
      time: displayedTime.current - past + fraction * (past + future),
      x,
    } : null)
  }

  function moveKey(event: KeyboardEvent<HTMLCanvasElement>) {
    if (event.key === "Escape") {
      setSelection(null)
      return
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
    event.preventDefault()
    const { past, future, inspect } = chartScales[scale]
    const start = displayedTime.current - past
    const width = event.currentTarget.clientWidth - plotLeft - plotRight
    const duration = past + future
    const step = event.shiftKey ? forecastStepDuration : inspect
    const offset = event.key === "ArrowLeft" ? -step : step
    const time = Math.max(start, Math.min(start + duration, (selection?.time ?? spot.time) + offset))
    setSelection({ time, x: plotLeft + width * (time - start) / duration })
  }

  const chosenForecast = selection ? forecastAt(projection, selection.time) : null
  const chosenTime = chosenForecast?.time ?? selection?.time
  let chosenPrice: number | undefined
  if (chosenTime !== undefined && chosenTime <= spot.time) {
    chosenPrice = observed.findLast((point) => point.time <= chosenTime)?.price
  } else if (chosenTime !== undefined && holdPrice && chosenTime <= displayedTime.current) {
    chosenPrice = spot.price
  }

  return (
    <>
      <div className="forecast-chart">
        <canvas ref={canvas} tabIndex={0} role="img"
          aria-label="Live Bitcoin price and five-minute forecast. Use the arrow keys to inspect prices. Hold Shift for 100-millisecond steps."
          onPointerMove={movePointer} onPointerLeave={() => setSelection(null)}
          onKeyDown={moveKey} onBlur={() => setSelection(null)} />
        <span className="btc-live-price" ref={livePrice}>
          <span className="sr-only">Current Bitcoin price </span>{usd.format(spot.price)}
        </span>
        {selection && chosenTime !== undefined && (chosenPrice !== undefined || chosenForecast) && (
          <div className="btc-chart-tooltip" role="status" style={{ left: `min(${selection.x + 10}px, 100% - 158px)` }}>
            <strong>{tradeTime.format(chosenTime)} UTC</strong>
            {chosenPrice !== undefined && <span>BTC price <b>{usd.format(chosenPrice)}</b></span>}
            {chosenForecast && <span>Forecast <b>{usd.format(chosenForecast.price)}</b></span>}
          </div>
        )}
      </div>
      <div className="btc-chart-footer">
        <ul className="btc-legend" aria-label="Chart legend">
          <li><i /> BTC price</li>
          <li><i /> Forecast</li>
        </ul>
        <div className="btc-chart-scales" role="group" aria-label="Chart view">
          <button type="button" aria-label="1-second live view" aria-pressed={scale === "1s"} onClick={() => {
            setScale("1s")
            setSelection(null)
          }}>1s</button>
          <button type="button" aria-label="Full five-minute forecast" aria-pressed={scale === "5m"} onClick={() => {
            setScale("5m")
            setSelection(null)
          }}>5m</button>
        </div>
      </div>
    </>
  )
}
