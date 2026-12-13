import { cache } from "react"
import type { MarketSnapshot } from "./explore-data"
import type { ForecastBootstrap, ForecastRound } from "./forecast-data"
import type { Leaderboard } from "./trader-data"

export const marketApi = process.env.ORIS_API_URL ?? "http://127.0.0.1:8080"

export function fetchMarket(path: string | URL, signal: AbortSignal) {
  const token = process.env.ORIS_API_TOKEN?.trim()
  return fetch(new URL(path, marketApi), {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    cache: "no-store",
    redirect: "error",
    signal,
  })
}

async function readSnapshot<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const timeout = AbortSignal.timeout(2500)
    const response = await fetchMarket(path, signal ? AbortSignal.any([signal, timeout]) : timeout)
    if (response.ok) return await response.json() as T
  } catch {
    // The page can render before the market API is available.
  }
  return null
}

export const readMarket = cache(() => readSnapshot<MarketSnapshot>("/explore"))
export const readLeaderboard = (signal?: AbortSignal) => readSnapshot<Leaderboard>("/traders", signal)
export const readForecastBootstrap = (signal?: AbortSignal) => readSnapshot<ForecastBootstrap>("/forecast/bootstrap", signal)
export const readForecastRound = (signal?: AbortSignal) => readSnapshot<ForecastRound>("/forecast/window", signal)
