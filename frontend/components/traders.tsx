"use client"

import { Wallet } from "lucide-react"
import { useEffect, useState } from "react"
import { copyTradeLabel, earningsPeriods, periodNames, type EarningsPeriod, type EarningsSubject } from "../lib/earnings-card"
import type { Leaderboard, Trader } from "../lib/trader-data"
import { EarningsDialog } from "./earnings-dialog"
import { GlassPanelBackdrop } from "./glass-panel-backdrop"

const compactUsd = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 2, signDisplay: "exceptZero",
})
const exactUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", signDisplay: "exceptZero" })
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 })
const utc = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })
const walletColors = ["var(--oris-rose)", "#ad4b2b", "#405481", "#387166", "#884076", "#635089"]

// Keep the same glass tint when a wallet changes rank or period.
function walletColor(address: string) {
  const index = address.charCodeAt(0) + address.charCodeAt(address.length - 1)
  return walletColors[index % walletColors.length]
}

const winRate = (trader: Trader) => trader.winningTokens / trader.soldTokens
const pollDelay = (board: Leaderboard) => {
  const refreshAt = board.refreshAfter ?? board.asOf + 32 * 60
  return Math.max(15_000, Math.min(10 * 60_000, refreshAt * 1_000 - Date.now()))
}

export function Traders({ initialBoard }: { initialBoard: Leaderboard | null }) {
  const [result, setResult] = useState(initialBoard)
  const [attempt, setAttempt] = useState(0)
  const [query, setQuery] = useState("")
  const [period, setPeriod] = useState<EarningsPeriod>(7)
  const [calculator, setCalculator] = useState<EarningsSubject | null>(null)

  useEffect(() => {
    const abort = new AbortController()
    let timer: number | undefined
    let fetching = false
    async function load() {
      if (fetching || document.visibilityState !== "visible") return
      fetching = true
      let delay = 5_000
      try {
        const response = await fetch("/api/traders", { signal: abort.signal })
        const board: Leaderboard | null = response.ok ? await response.json() : null
        if (board && !abort.signal.aborted) {
          setResult((previous) => !previous || board.asOf >= previous.asOf ? board : previous)
          delay = pollDelay(board)
        }
      } catch {
        // Keep the last board visible while the API recovers.
      } finally {
        fetching = false
        if (!abort.signal.aborted) timer = window.setTimeout(load, delay)
      }
    }
    function resume() {
      if (document.visibilityState !== "visible") return
      window.clearTimeout(timer)
      void load()
    }
    if (!initialBoard || attempt) void load()
    else timer = window.setTimeout(load, pollDelay(initialBoard))
    document.addEventListener("visibilitychange", resume)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", resume)
      abort.abort()
    }
  }, [initialBoard, attempt])

  const rows = (result?.windows.find((window) => window.days === period)?.traders ?? [])
    .map((trader, index) => ({ trader, rank: index + 1 }))
    .filter(({ trader }) => trader.address.includes(query.trim()))

  return (
    <>
      <main className="main traders-page">
        <div className="intro"><h1>Top Solana traders</h1></div>
        <section className="pools traders" aria-labelledby="traders-heading">
          <div className="pool-table glass-panel">
            <GlassPanelBackdrop />
            <div className="listhead">
              <h2 id="traders-heading">Leaderboard</h2>
              <div className="filters">
                <div className="sort-picker">
                  <select aria-label="Leaderboard period" value={period} onChange={(event) => setPeriod(Number(event.currentTarget.value) as EarningsPeriod)}>
                    {earningsPeriods.map((days) => <option key={days} value={days}>{periodNames[days]}</option>)}
                  </select>
                  <img src="/icons/chevron-down.svg" width="15" height="15" alt="" />
                </div>
                <label className="field">
                  <img src="/icons/search.svg" width="15" height="15" alt="" />
                  <input type="search" aria-label="Search wallets" placeholder="Search wallets" maxLength={44} value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
                </label>
              </div>
            </div>
            <table className="traders-table">
              <thead><tr className="colhead">
                <th scope="col" className="trader-rank" aria-label="Win rate rank">#</th>
                <th scope="col">Wallet</th>
                <th scope="col" className="trader-win" aria-sort="descending">Win rate</th>
                <th scope="col" className="trader-pnl">Realized PnL</th>
                <th scope="col" className="trader-action"><span className="sr-only">Copy-trade calculator</span></th>
              </tr></thead>
              <tbody>
                {rows.map(({ trader, rank }) => {
                  const short = `${trader.address.slice(0, 4)}…${trader.address.slice(-4)}`
                  const pnl = Number(trader.realizedPnlUsd)
                  return (
                    <tr className="trader-row" key={trader.address}>
                      <td className="trader-rank num">{rank}</td>
                      <td>
                        <a className="trader-wallet" href={`https://solscan.io/account/${trader.address}`} target="_blank" rel="noopener noreferrer" title={trader.address} aria-label={`View wallet ${trader.address} on Solscan`}>
                          <span className="trader-avatar" style={{ color: walletColor(trader.address) }}>
                            <Wallet size={16} aria-hidden="true" />
                          </span>
                          <b>{short}</b>
                        </a>
                      </td>
                      <td className="trader-win num">
                        <span className="trader-win-rate">{percent.format(winRate(trader))}</span>
                        <span className="trader-win-count" title={`${trader.winningTokens} of ${trader.soldTokens} tokens profitable`}>
                          {trader.winningTokens}/{trader.soldTokens} tokens
                        </span>
                      </td>
                      <td className={`trader-pnl num${pnl > 0 ? " positive" : pnl < 0 ? " negative" : ""}`} title={exactUsd.format(pnl)}>{compactUsd.format(pnl)}</td>
                      <td className="trader-action">
                        <button className="trader-calculator" type="button" aria-haspopup="dialog" aria-label={`${copyTradeLabel} for ${short}`} title={copyTradeLabel} onClick={() => {
                          if (result) setCalculator({ kind: "copyTrade", wallet: trader.address, asOf: result.asOf, initialPeriod: period })
                        }}>
                          <img src="/icons/moneybag.svg" width="19" height="19" alt="" />
                        </button>
                      </td>
                    </tr>
                  )
                })}
                {rows.length === 0 && <tr><td colSpan={5}>
                  <div className="empty" role="status">{result === null ? "Trader data unavailable" : query ? "No wallets match your search." : "No ranked wallets for this period."}</div>
                </td></tr>}
              </tbody>
            </table>
          </div>
          {result === null && <div className="pool-search-more"><button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</button></div>}
          {result && <time className="traders-as-of" dateTime={new Date(result.asOf * 1000).toISOString()}>As of {utc.format(result.asOf * 1000)} UTC</time>}
        </section>
        <footer className="data-sources">Powered by CoinGecko</footer>
      </main>
      {calculator && <EarningsDialog subject={calculator} onClose={() => setCalculator(null)} />}
    </>
  )
}
