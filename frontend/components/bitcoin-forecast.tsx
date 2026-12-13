"use client"

import { ArrowDown, ArrowUp, Target, Timer } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { forecastDuration, roundOpening, sampleForecast, usd, type ForecastBootstrap, type ForecastRound } from "../lib/forecast-data"
import { BitcoinForecastChart } from "./bitcoin-forecast-chart"
import { GlassPanelBackdrop } from "./glass-panel-backdrop"
import { useCoinbaseTrades } from "./use-coinbase-trades"

const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 })
const openingTime = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
const roundLoadingWindowMs = 15_000

function PriceLoading({ label }: { label: string }) {
  return (
    <span className="btc-price-loading" role="status">
      <span className="sr-only">{label}</span>
    </span>
  )
}

export function BitcoinForecast({ viewedAt, snapshot }: { viewedAt: number; snapshot: ForecastBootstrap | null }) {
  const { history, spot, connected } = useCoinbaseTrades(snapshot?.bitcoin)
  const initialTime = snapshot?.round?.serverTime ?? viewedAt
  const [round, setRound] = useState(snapshot?.round ?? null)
  const [now, setNow] = useState(initialTime)
  const [initialRoundPending, setInitialRoundPending] = useState(snapshot == null)

  useEffect(() => {
    let request: AbortController | null = null
    let poller: number | undefined
    let offset = initialTime - Date.now()
    const tick = () => setNow(Date.now() + offset)
    const refresh = async () => {
      window.clearTimeout(poller)
      if (request || document.visibilityState !== "visible") return
      const abort = new AbortController()
      request = abort
      const sentAt = performance.now()
      let delay = 2_000
      try {
        const response = await fetch("/api/forecast/window", {
          cache: "no-store",
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4_000)]),
        })
        if (response.ok) {
          const latest: ForecastRound | null = await response.json()
          if (!abort.signal.aborted && latest) {
            const serverNow = latest.serverTime + (performance.now() - sentAt) / 2
            offset = serverNow - Date.now()
            setNow(serverNow)
            setRound((current) => current?.startsAt === latest.startsAt && current.forecast
              ? { ...latest, forecast: current.forecast }
              : latest)
            const untilOpening = latest.endsAt - serverNow
            delay = !latest.forecast && serverNow - latest.startsAt < roundLoadingWindowMs
              ? 750
              : Math.max(250, Math.min(30_000, untilOpening + 100))
          }
        }
      } catch {
        // Keep drawing the locked forecast until this round ends.
      } finally {
        request = null
        if (!abort.signal.aborted) {
          setInitialRoundPending(false)
          poller = window.setTimeout(refresh, delay)
        }
      }
    }

    tick()
    void refresh()
    const clock = window.setInterval(tick, 1_000)
    document.addEventListener("visibilitychange", refresh)
    return () => {
      request?.abort()
      window.clearInterval(clock)
      window.clearTimeout(poller)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [initialTime])

  const startsAt = roundOpening(now)
  const activeRound = round?.startsAt === startsAt ? round : null
  const roundLoading = initialRoundPending || now - startsAt < roundLoadingWindowMs
  const forecast = activeRound?.forecast
  const projection = useMemo(() => sampleForecast(forecast), [forecast])
  const openingPrice = projection?.[0].price ?? activeRound?.openingPrice
  const projected = projection?.at(-1)
  const change = projected && openingPrice != null ? projected.price - openingPrice : 0
  const Direction = change > 0 ? ArrowUp : change < 0 ? ArrowDown : null
  const secondsLeft = Math.ceil((startsAt + forecastDuration - now) / 1_000)
  const countdown = `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`
  const status = connected ? "Live" : spot ? "Reconnecting" : "Connecting"
  const winRate = round?.winRate

  return (
    <>
      <main className="main btc-page">
        <div className="btc-intro">
          <div className="btc-title">
            <img className="btc-symbol" src="/icons/tokens/btc.png" alt="" width="48" height="48" />
            <h1>BTC Forecast</h1>
          </div>
          <div className="btc-win-rate" title="Shared forecasts scored against Coinbase BTC/USD direction">
            <Target size={17} aria-hidden="true" /> Win rate <b>{winRate == null ? "—" : percent.format(winRate)}</b>
          </div>
          <span className="sr-only" role="status">{status}</span>
        </div>

        <section className="btc-price-card glass-panel" aria-labelledby="forecast-heading">
          <GlassPanelBackdrop />
          <div className="btc-price-heading">
            <div>
              <h2 id="forecast-heading">Opening price</h2>
              <strong className="btc-price">
                {openingPrice != null ? usd.format(openingPrice)
                  : roundLoading ? <PriceLoading label="Loading opening price" /> : "—"}
              </strong>
              <time className="btc-open-time" dateTime={new Date(startsAt).toISOString()}>{openingTime.format(startsAt)} UTC</time>
            </div>
            <div className="btc-projection">
              <h3>5 min forecast</h3>
              <div className="btc-projection-price">
                <strong>
                  {projected ? usd.format(projected.price)
                    : roundLoading ? <PriceLoading label="Loading five-minute forecast" /> : "—"}
                </strong>
                {Direction && <span className={`btc-direction${change > 0 ? " is-up" : " is-down"}`}>
                  <Direction size={18} strokeWidth={2.5} aria-hidden="true" />
                  <span className="sr-only">{change > 0 ? "Forecast up" : "Forecast down"}</span>
                </span>}
              </div>
              <small title="Aligned with Polymarket’s five-minute BTC rounds">
                <Timer size={14} aria-hidden="true" />{projected ? "Resets in" : "Round ends in"} {countdown}
              </small>
            </div>
          </div>
          <BitcoinForecastChart history={history} spot={spot} projection={projection} holdPrice={connected} />
        </section>

        <footer className="btc-source">Forecast powered by CoinGecko</footer>
      </main>
    </>
  )
}
