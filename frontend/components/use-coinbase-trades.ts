"use client"

import { useEffect, useState } from "react"
import { bitcoinQuoteTimeout, historyDuration, type BitcoinHistory, type ForecastBootstrap, type Point } from "../lib/forecast-data"

const product = "BTC-USD"
const socketUrl = "wss://ws-feed.exchange.coinbase.com"
const plotInterval = 500
const gapThreshold = 3_000
const backfillRetryDelay = 5_500
const emptyHistory: BitcoinHistory = { history: [], spot: null }

type Trade = Point & { id: number }
type Gap = { after: number; before: number }
type TradeMessage = { trade_id?: unknown; time?: unknown; price?: unknown }
type Feed = BitcoinHistory & { connected: boolean }

function readTrade(message: TradeMessage): Trade | null {
  if (typeof message.time !== "string" || typeof message.price !== "string" || typeof message.trade_id !== "number") return null
  const time = Date.parse(message.time)
  const price = Number(message.price)
  if (!Number.isFinite(time) || !Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(message.trade_id)) return null
  return { time, price, id: message.trade_id }
}

function isNewer(trade: Trade, current: Trade | null | undefined) {
  return !current || trade.time > current.time || (trade.time === current.time && trade.id > current.id)
}

export function useCoinbaseTrades(initialHistory = emptyHistory) {
  const [feed, setFeed] = useState<Feed>({ ...initialHistory, connected: false })

  useEffect(() => {
    const samples = new Map<number, Trade>()
    const gaps: Gap[] = []
    let latest: Trade | null = null
    let lastTicker: Trade | null = null
    let lastTickerAt = 0
    let openGap: Gap | undefined
    let socket: WebSocket | null = null
    let backfill: AbortController | null = null
    let backfillThrough = 0
    let backfillRetry: number | undefined
    let retryDelay = 1_000
    let retry: number | undefined
    let draw: number | undefined

    function record(trade: Trade) {
      if (isNewer(trade, latest)) latest = trade
      const bucket = Math.floor(trade.time / plotInterval)
      if (isNewer(trade, samples.get(bucket))) samples.set(bucket, trade)
    }

    function mergeHistory(bitcoin: BitcoinHistory) {
      for (const point of bitcoin.history) record({ ...point, id: -1 })
      if (bitcoin.spot) record({ ...bitcoin.spot, id: -1 })
    }

    function render() {
      if (draw !== undefined) return
      draw = window.setTimeout(() => {
        draw = undefined
        const cutoff = (latest?.time ?? Date.now()) - historyDuration
        for (const [bucket, trade] of samples) {
          if (trade.time < cutoff) samples.delete(bucket)
        }
        while (gaps[0]?.before < cutoff) gaps.shift()
        const ordered = [...samples.values()].sort((a, b) => a.time - b.time)
        const history = ordered.map((point, index) => {
          const previous = ordered[index - 1]
          if (previous && point.time - previous.time > gapThreshold
            && gaps.some((gap) => previous.time < gap.before && point.time > gap.after)) {
            return { ...point, breakBefore: true }
          }
          return point
        })
        const connected = socket?.readyState === WebSocket.OPEN && openGap === undefined
          && lastTicker !== null && Date.now() - lastTicker.time <= bitcoinQuoteTimeout
        setFeed({ history, spot: history.at(-1) ?? null, connected })
      }, 50)
    }

    function loadHistory(through: number, allowRetry = true) {
      backfillThrough = Math.max(backfillThrough, through)
      if (backfill || backfillRetry !== undefined) return
      const request = new AbortController()
      backfill = request
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4_000)])
      let fetchedThrough = 0
      void fetch("/api/forecast/bootstrap", { signal, cache: "no-store" }).then(async (response) => {
        if (!response.ok) return
        const { bitcoin }: ForecastBootstrap = await response.json()
        if (request.signal.aborted) return
        mergeHistory(bitcoin)
        fetchedThrough = bitcoin.spot?.time ?? 0
        render()
      }).catch(() => {}).finally(() => {
        if (backfill !== request) return
        backfill = null
        if (!allowRetry || fetchedThrough >= backfillThrough) return
        backfillRetry = window.setTimeout(() => {
          backfillRetry = undefined
          loadHistory(backfillThrough, false)
        }, backfillRetryDelay)
      })
    }

    function markDisconnect() {
      if (!lastTicker || openGap) return
      openGap = { after: lastTicker.time, before: Infinity }
      gaps.push(openGap)
    }

    mergeHistory(initialHistory)

    function connect() {
      if (socket || document.visibilityState !== "visible") return
      const connection = new WebSocket(socketUrl)
      socket = connection
      lastTickerAt = Date.now()
      if (openGap || !latest || lastTickerAt - latest.time > gapThreshold) loadHistory(lastTickerAt)
      connection.onopen = () => {
        connection.send(JSON.stringify({ type: "subscribe", product_ids: [product], channels: ["ticker", "heartbeat"] }))
      }
      connection.onmessage = ({ data }) => {
        if (socket !== connection || typeof data !== "string") return
        try {
          const message = JSON.parse(data)
          if (message.type !== "ticker" || message.product_id !== product) return
          const trade = readTrade(message)
          if (!trade || !isNewer(trade, lastTicker)) return
          const previous = lastTicker ?? latest
          if (previous && trade.time - previous.time > gapThreshold) {
            if (!openGap) gaps.push({ after: previous.time, before: trade.time })
            loadHistory(trade.time)
          }
          if (openGap) openGap.before = trade.time
          openGap = undefined
          lastTicker = trade
          lastTickerAt = Date.now()
          retryDelay = 1_000
          record(trade)
          render()
        } catch {
          // Ignore payloads outside the Coinbase ticker protocol.
        }
      }
      connection.onerror = () => connection.close()
      connection.onclose = () => {
        if (socket !== connection) return
        socket = null
        markDisconnect()
        render()
        if (document.visibilityState === "visible") {
          retry = window.setTimeout(connect, retryDelay)
          retryDelay = Math.min(retryDelay * 2, bitcoinQuoteTimeout)
        }
      }
    }

    function disconnect() {
      window.clearTimeout(retry)
      window.clearTimeout(backfillRetry)
      backfillRetry = undefined
      backfill?.abort()
      backfill = null
      markDisconnect()
      const connection = socket
      socket = null
      connection?.close()
    }

    function visibility() {
      if (document.visibilityState === "visible") {
        window.clearTimeout(retry)
        connect()
      } else {
        disconnect()
        render()
      }
    }

    visibility()
    document.addEventListener("visibilitychange", visibility)
    const watchdog = window.setInterval(() => {
      const now = Date.now()
      if (socket && (now - lastTickerAt > bitcoinQuoteTimeout
        || (lastTicker && !openGap && now - lastTicker.time > bitcoinQuoteTimeout))) socket.close()
    }, 1_000)

    return () => {
      disconnect()
      window.clearTimeout(draw)
      window.clearInterval(watchdog)
      document.removeEventListener("visibilitychange", visibility)
    }
  }, [initialHistory])

  return feed
}
