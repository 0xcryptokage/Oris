"use client"

import { useEffect, useState } from "react"
import { bitcoinQuoteTimeout, historyDuration, type BitcoinHistory, type ForecastBootstrap, type Point } from "../lib/forecast-data"

const product = "BTC-USD"
const socketUrl = "wss://ws-feed.exchange.coinbase.com"
const plotInterval = 500
const emptyHistory: BitcoinHistory = { history: [], spot: null }

type Trade = Point & { id: number }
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
    let cached = initialHistory
    let latest: Trade | null = cached.spot && { ...cached.spot, id: -1 }
    let socket: WebSocket | null = null
    let backfill: AbortController | null = null
    let lastMessage = 0
    let receivedTrade = false
    let retryDelay = 1_000
    let retry: number | undefined
    let draw: number | undefined

    function record(trade: Trade) {
      if (isNewer(trade, latest)) latest = trade
      const bucket = Math.floor(trade.time / plotInterval)
      if (isNewer(trade, samples.get(bucket))) samples.set(bucket, trade)
    }

    function render() {
      if (draw !== undefined) return
      draw = window.setTimeout(() => {
        draw = undefined
        const cutoff = (latest?.time ?? Date.now()) - historyDuration
        for (const [bucket, trade] of samples) {
          if (trade.time < cutoff) samples.delete(bucket)
        }
        const ordered = [...samples.values()].sort((a, b) => a.time - b.time)
        const firstTrade = ordered[0]?.time ?? Infinity
        const history = [...cached.history.filter((point) => point.time >= cutoff && point.time < firstTrade), ...ordered]
        const connected = receivedTrade && socket?.readyState === WebSocket.OPEN
          && latest !== null && Date.now() - latest.time <= bitcoinQuoteTimeout
        setFeed({ history, spot: latest, connected })
      }, 50)
    }

    function loadHistory() {
      backfill?.abort()
      const request = new AbortController()
      backfill = request
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4_000)])
      void fetch("/api/forecast/bootstrap", { signal, cache: "no-store" }).then(async (response) => {
        if (!response.ok) return
        const { bitcoin }: ForecastBootstrap = await response.json()
        if (request.signal.aborted || !bitcoin.spot || (cached.spot && bitcoin.spot.time < cached.spot.time)) return
        cached = bitcoin
        const observed = { ...bitcoin.spot, id: -1 }
        if (isNewer(observed, latest)) latest = observed
        render()
      }).catch(() => {})
    }

    function connect() {
      if (socket || document.visibilityState !== "visible") return
      const connection = new WebSocket(socketUrl)
      socket = connection
      lastMessage = Date.now()
      receivedTrade = false
      if (!cached.spot || Date.now() - cached.spot.time > bitcoinQuoteTimeout) loadHistory()
      connection.onopen = () => {
        connection.send(JSON.stringify({ type: "subscribe", product_ids: [product], channels: ["ticker", "heartbeat"] }))
      }
      connection.onmessage = ({ data }) => {
        if (socket !== connection || typeof data !== "string") return
        lastMessage = Date.now()
        try {
          const message = JSON.parse(data)
          if (message.type !== "ticker" || message.product_id !== product) return
          const trade = readTrade(message)
          if (!trade) return
          receivedTrade = true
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
        receivedTrade = false
        render()
        if (document.visibilityState === "visible") {
          retry = window.setTimeout(connect, retryDelay)
          retryDelay = Math.min(retryDelay * 2, bitcoinQuoteTimeout)
        }
      }
    }

    function disconnect() {
      window.clearTimeout(retry)
      backfill?.abort()
      const connection = socket
      socket = null
      connection?.close()
      receivedTrade = false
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
      if (socket && Date.now() - lastMessage > bitcoinQuoteTimeout) socket.close()
      if (receivedTrade && latest && Date.now() - latest.time > bitcoinQuoteTimeout) {
        receivedTrade = false
        render()
      }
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
