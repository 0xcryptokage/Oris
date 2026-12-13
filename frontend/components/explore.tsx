"use client"

import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"

import { presentPool, tokenIcon, tokenLabel, type MarketSnapshot, type Pool } from "../lib/explore-data"
import { EarningsDialog } from "./earnings-dialog"
import { calculateEarningsLabel } from "../lib/earnings-card"
import { GlassPanelBackdrop } from "./glass-panel-backdrop"
import { SolanaTvlChart } from "./solana-tvl-chart"
import { usePoolSearch } from "./use-pool-search"

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
const date = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", timeZone: "UTC", hourCycle: "h23",
})
const percentage = new Intl.NumberFormat("en-US", { maximumFractionDigits: 8 })
const aprPercentage = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 })
const count = new Intl.NumberFormat("en-US")
const sortLabels = { vol: "24h volume", liq: "Liquidity", apr: "Est. fee APR" }
const sortKeys = { vol: "volume24hUsd", liq: "liquidityUsd", apr: "feeAprPercent" } as const
const volumeAprMethod = "Pool-wide estimate using 24h volume, current liquidity and the share of volume paid to LPs."
type Sort = keyof typeof sortLabels

function compactMoney(value: string | null | undefined, digits = 2) {
  if (value == null) return "Unavailable"
  const dollars = Number(value)
  if (dollars >= 1_000_000_000) return `$${(dollars / 1_000_000_000).toFixed(digits)}B`
  if (dollars >= 1_000_000) return `$${(dollars / 1_000_000).toFixed(digits)}M`
  if (dollars >= 1000) return `$${Math.round(dollars / 1000)}K`
  return dollars > 0 && dollars < 0.01 ? "<$0.01" : usd.format(dollars)
}

const venueColors = ["var(--oris-plum)", "var(--oris-poppy)", "var(--oris-rose)", "#916960"]

function MarketOverview({ snapshot, viewedAt }: { snapshot: MarketSnapshot | null; viewedAt: number }) {
  const market = snapshot?.markets
  const venueVolumes = market?.venueVolumes ?? []
  const totalVolume = Number(market?.volume24hUsd)
  const showBreakdown = totalVolume > 0 && venueVolumes.length > 0
  const active = snapshot?.activeLiquidity
  const latest = active?.history.at(-1)
  const history = active?.history.map(point => ({
    day: date.format(new Date(point.fetchedAt * 1_000)) + " UTC",
    timestamp: point.fetchedAt,
    tvl: Number(point.liquidityUsd) / 1_000_000,
  })) ?? []
  const stale = active && latest && viewedAt - latest.fetchedAt > active.refreshIntervalSeconds + 600
  const snapshotTitle = latest ? `${history.at(-1)?.day}${latest.scanLimited ? " · Partial scan coverage" : ""}` : undefined

  return (
    <section className="market" aria-label="Market overview">
      <div className="metric glass-panel">
        <GlassPanelBackdrop tone="dark" />
        <div className="metric-copy">
          <div className="eyebrow">Active Solana DEX liquidity</div>
          <strong
            className={latest ? undefined : "market-unavailable"}
            title={snapshotTitle}
          >{active?.refreshing && !latest ? "Scanning pools…" : compactMoney(latest?.liquidityUsd)}</strong>
          {stale && <p className="liquidity-status">Stale snapshot</p>}
        </div>
        {history.length > 0 && (
          <div className="history" aria-label="Active Solana DEX liquidity history">
            <SolanaTvlChart data={history} />
          </div>
        )}
      </div>
      <div className="breakdown glass-panel">
        <GlassPanelBackdrop />
        <div className="volume-summary">
          <div className="eyebrow">24h tracked volume</div>
          <strong className={market?.volume24hUsd == null ? "market-unavailable" : undefined}>{compactMoney(market?.volume24hUsd)}</strong>
          {showBreakdown && <div className="segments" aria-hidden="true">
            {venueVolumes.map(({ venue, volumeUsd }, i) => (
              <span key={venue} style={{ flex: Number(volumeUsd), background: venueColors[i] }} />
            ))}
          </div>}
        </div>
        {showBreakdown && <ul className="venue-legend" aria-label="Volume by venue">
          {venueVolumes.map(({ venue, volumeUsd }, i) => (
            <li key={venue}>
              <span className="dot" style={{ background: venueColors[i] }} aria-hidden="true" />
              <span>{venue}</span>
              <span className="venue-share">{((Number(volumeUsd) / totalVolume) * 100).toFixed(1)}%</span>
            </li>
          ))}
        </ul>}
      </div>
    </section>
  )
}

function PoolDetails({ pool, label }: { pool: Pool; label: string }) {
  const address = pool.address
  const [copied, setCopied] = useState(false)
  const [manual, setManual] = useState(false)
  const [announcement, setAnnouncement] = useState("")
  const manualField = useRef<HTMLInputElement>(null)
  const copyTimeout = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(copyTimeout.current), [])

  useEffect(() => {
    if (manual) {
      manualField.current?.focus()
      manualField.current?.select()
    }
  }, [manual])

  async function copyAddress() {
    if (!address) return
    try {
      await navigator.clipboard.writeText(address)
      setCopied(true)
      setManual(false)
      setAnnouncement("Pool contract copied.")
      window.clearTimeout(copyTimeout.current)
      copyTimeout.current = window.setTimeout(() => setCopied(false), 1500)
    } catch {
      setManual(true)
      manualField.current?.focus()
      manualField.current?.select()
      setAnnouncement("Pool contract selected for copying.")
    }
  }

  return (
    <div className="pool-drawer">
      <div className="pool-details">
        <div className="pool-contract">
          <h3>Pool contract</h3>
          {address ? (
            <button
              type="button"
              className="pool-contract-value pool-copy-address"
              title={address}
              onClick={copyAddress}
              aria-label={`Copy pool contract for ${label}`}
            >
              <span>{copied ? "Copied" : `${address.slice(0, 4)}…${address.slice(-4)}`}</span>
              <img src="/icons/copy.svg" width="15" height="15" alt="" />
            </button>
          ) : <p className="pool-contract-value">Unavailable</p>}
        </div>
        {pool.liquidityUrl && (
          <a
            className="pool-view"
            href={pool.liquidityUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`View ${label} pool to add liquidity (opens in a new tab)`}
          >
            View pool <img src="/icons/external-link.svg" width="15" height="15" alt="" />
          </a>
        )}
        <div className="pool-activity">
          <h3>24h activity</h3>
          <dl>
            <div><dt>Buys</dt><dd>{pool.buys24h == null ? "—" : count.format(pool.buys24h)}</dd></div>
            <div><dt>Sells</dt><dd>{pool.sells24h == null ? "—" : count.format(pool.sells24h)}</dd></div>
            <div><dt>Unique wallets</dt><dd>{pool.uniqueTraders24h == null ? "—" : count.format(pool.uniqueTraders24h)}</dd></div>
          </dl>
        </div>
        <dl className="pool-fee">
          <dt>Swap fee</dt>
          <dd>{pool.feeAprBasis === "observedRate" ? "Variable" : pool.swapFeePercent == null ? "Unavailable" : `${percentage.format(Number(pool.swapFeePercent))}%`}</dd>
        </dl>
        {manual && <input ref={manualField} className="pool-address-manual" aria-label="Pool contract" readOnly value={address} />}
      </div>
      <p className="sr-only" role="status">{announcement}</p>
    </div>
  )
}

function PoolTokenIcon({ token }: { token: Pool["base"] }) {
  const icon = tokenIcon(token)
  const [failedIcon, setFailedIcon] = useState<string | null>(null)
  return icon && icon !== failedIcon
    ? <img className="coin" src={icon} width="31" height="31" alt="" loading="lazy" onError={() => setFailedIcon(icon)} />
    : <span className="coin token-initial" aria-hidden="true">{tokenLabel(token).slice(0, 1)}</span>
}

function PoolEntry({ pool, sort, expanded, onToggle, onCalculate }: {
  pool: Pool
  sort: Sort
  expanded: boolean
  onToggle: (open: boolean) => void
  onCalculate: () => void
}) {
  const label = `${pool.pair} on ${pool.dex}`
  const apr = pool.feeAprPercent == null ? null : Number(pool.feeAprPercent)
  const feeApr = apr == null ? null : apr > 0 && apr < 0.01 ? "<0.01%" : `${aprPercentage.format(apr)}%`
  const aprText = feeApr ?? "—"
  const lpRate = pool.lpFeeRatePercent == null ? null : percentage.format(Number(pool.lpFeeRatePercent))
  const aprMethod = lpRate == null ? volumeAprMethod : `${volumeAprMethod} ${lpRate}% LP fee rate${pool.feeAprBasis === "observedRate" ? " observed over 24h" : ""}.`
  const aprTitle = feeApr == null ? "Estimated fee APR unavailable" : aprMethod
  const mobileValue = sort === "apr" ? aprText : compactMoney(pool[sortKeys[sort]], sort === "liq" ? 1 : 2)
  return (
    <div className="pool-entry">
      <details className="pool-disclosure" data-pool={pool.address} open={expanded} onToggle={(event) => onToggle(event.currentTarget.open)}>
        <summary className="pool-grid pool-row" aria-label={`${label} details`} aria-description={feeApr == null ? undefined : `Estimated fee APR ${feeApr}. ${aprMethod}`}>
          <span className="pair">
            <span className="tokenstack">
              {[pool.base, pool.quote].map(token => <PoolTokenIcon key={token.mint} token={token} />)}
            </span>
            <span className="pair-labels"><b title={pool.pair}>{pool.pair}</b><small title={pool.dex}>{pool.dex}</small></span>
          </span>
          <span className="num desktop">{compactMoney(pool.liquidityUsd, 1)}</span>
          <span className="num desktop">{compactMoney(pool.volume24hUsd)}</span>
          <span className={feeApr == null ? "num desktop unknown" : "num desktop"} title={aprTitle}>{aprText}</span>
          <span className="num mobmetric" title={sort === "apr" ? aprTitle : undefined}>{mobileValue}</span>
        </summary>
        <PoolDetails pool={pool} label={label} />
      </details>
      <button className="pool-calculator" type="button" onClick={onCalculate} title={calculateEarningsLabel} aria-haspopup="dialog" aria-label={`${calculateEarningsLabel} for ${label}`}>
        <img src="/icons/moneybag.svg" width="19" height="19" alt="" />
      </button>
    </div>
  )
}

export function Explore({ snapshot, viewedAt }: { snapshot: MarketSnapshot | null; viewedAt: number }) {
  const router = useRouter()
  const hasActiveLiquidity = snapshot?.activeLiquidity != null
  useEffect(() => {
    if (!hasActiveLiquidity) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") router.refresh()
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [hasActiveLiquidity, router])
  const search = usePoolSearch()
  const [sort, setSort] = useState<Sort>("vol")
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [calculator, openCalculator] = useState<Pool | null>(null)
  const fetchedAt = snapshot?.markets?.fetchedAt
  const pools = (snapshot?.markets?.pools ?? []).map(presentPool)
  const tracked = new Map(pools.map(pool => [pool.address, pool]))
  const query = search.query.toLowerCase()
  const fullAddress = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(search.query)
  const matches = new Map(pools
    .filter(pool => fullAddress
      ? [pool.address, pool.base.mint, pool.quote.mint].includes(search.query)
      : `${pool.pair} ${pool.dex} ${pool.address} ${pool.base.mint} ${pool.quote.mint}`.toLowerCase().includes(query))
    .map(pool => [pool.address, pool]))
  for (const pool of search.pools) {
    matches.set(pool.address, tracked.get(pool.address) ?? presentPool(pool))
  }
  const visiblePools = [...matches.values()]
    .sort((a, b) => Number(b[sortKeys[sort]] ?? -1) - Number(a[sortKeys[sort]] ?? -1))
  const emptyMessage = search.query
    ? search.pending ? "Searching pools…" : search.error ? "Pool search unavailable" : "No pools match your search."
    : fetchedAt == null ? "Pool data unavailable" : "No pools available."

  function setPoolExpanded(id: string, open: boolean) {
    setExpanded((current) => {
      if (current.has(id) === open) return current
      const next = new Set(current)
      if (open) next.add(id)
      else next.delete(id)
      return next
    })
  }

  return (
    <>
      <main className="main" id="top">
        <div className="intro">
          <h1>Find liquidity pool</h1>
        </div>
        <MarketOverview snapshot={snapshot} viewedAt={viewedAt} />

        <section className="pools" aria-labelledby="pools-heading">
          <div className="pool-table glass-panel">
            <GlassPanelBackdrop />
            <div className="listhead">
              <h2 id="pools-heading">Pool explorer</h2>
              <div className="filters">
                <div className="sort-picker">
                  <select aria-label="Sort pools" value={sort} onChange={(event) => setSort(event.currentTarget.value as Sort)}>
                    {Object.entries(sortLabels).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                  </select>
                  <img src="/icons/chevron-down.svg" width="15" height="15" alt="" />
                </div>
                <label className="field">
                  <img src="/icons/search.svg" width="15" height="15" alt="" />
                  <input type="search" aria-label="Search pools" placeholder="Search pools" maxLength={128} value={search.text} onChange={(event) => search.setSearch(event.currentTarget.value)} />
                </label>
              </div>
            </div>
            <div className="pool-grid colhead" aria-hidden="true">
              <span>Pool / DEX</span><span className="desktop">Liquidity</span><span className="desktop">24h volume</span>
              <span className="desktop">Est. fee APR</span><span className="mobmetric">{sortLabels[sort]}</span><span />
            </div>
            <div aria-busy={search.pending}>
              {visiblePools.length ? visiblePools.map((pool) => (
                <PoolEntry key={pool.address} pool={pool} sort={sort} expanded={expanded.has(pool.address)}
                  onToggle={(open) => setPoolExpanded(pool.address, open)} onCalculate={() => openCalculator(pool)} />
              )) : <div className="empty" role="status">{emptyMessage}</div>}
            </div>
          </div>
          {(search.error || search.hasMore) && <div className="pool-search-more">
            {search.error
              ? <button type="button" onClick={search.retry}>Retry search</button>
              : <button type="button" disabled={search.pending} onClick={search.loadMore}>{search.pending ? "Loading more…" : "Load more"}</button>}
          </div>}
        </section>
        <footer className="data-sources">
          <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">Powered by CoinGecko</a>
        </footer>
      </main>

      {calculator && <EarningsDialog key={calculator.address} subject={{ kind: "pool", pool: calculator }} onClose={() => openCalculator(null)} />}
    </>
  )
}
