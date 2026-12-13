import type { EarningsPeriod } from "./earnings-card"

export type Trader = {
  address: string
  realizedPnlUsd: string
  winningTokens: number
  soldTokens: number
}

export type Leaderboard = {
  asOf: number
  refreshAfter?: number
  poolsSampled: number
  windows: { days: EarningsPeriod; traders: Trader[] }[]
}
