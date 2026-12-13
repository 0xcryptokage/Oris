"use client"

import { ChartSpline, Layers, UsersRound } from "lucide-react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { useEffect, useState } from "react"
import type { MarketSnapshot } from "../lib/explore-data"
import { GlassLayer, type GlassOptics } from "./liquid-glass/glass-layer"
import { NavGlassThumb } from "./nav-glass-thumb"

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
const date = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", timeZone: "UTC", hourCycle: "h23",
})
const pages = [
  { href: "/", label: "Forecast", Icon: ChartSpline },
  { href: "/traders", label: "Traders", Icon: UsersRound },
  { href: "/explore", label: "Pools", Icon: Layers },
]

const navGlass: GlassOptics = {
  bendMode: "bezel",
  bendDepth: 0.32,
  refraction: 1.2,
  rimShine: 0.64,
  dispersion: 0.08,
  inner: 0.15,
  reflection: 0.14,
  bevel: 0.55,
  rimWidth: 0.55,
  borderColor: "white",
  borderAlpha: 0.92,
  outlineAlpha: 0.04,
  shadow: 0.28,
  cursorLight: true,
}

export function OrisHeader({ initialQuote, viewedAt }: {
  initialQuote: MarketSnapshot["sol"] | undefined
  viewedAt: number
}) {
  const pathname = usePathname()
  const [refreshedQuote, setRefreshedQuote] = useState<MarketSnapshot["sol"]>(null)
  const [checkedAt, setCheckedAt] = useState(viewedAt)

  useEffect(() => {
    let request: AbortController | undefined

    async function refresh() {
      if (request || document.visibilityState !== "visible") return
      const abort = new AbortController()
      request = abort
      try {
        const response = await fetch("/api/sol-quote", { signal: abort.signal, cache: "no-store" })
        if (response.ok) {
          const latest: MarketSnapshot["sol"] = await response.json()
          if (latest && !abort.signal.aborted) setRefreshedQuote(latest)
        }
      } catch {
        // Keep the last received price while the market API is unavailable.
      } finally {
        if (!abort.signal.aborted) setCheckedAt(Math.floor(Date.now() / 1000))
        request = undefined
      }
    }

    const timer = window.setInterval(refresh, 60_000)
    document.addEventListener("visibilitychange", refresh)
    return () => {
      request?.abort()
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [])

  const quote = refreshedQuote && (!initialQuote || refreshedQuote.fetchedAt >= initialQuote.fetchedAt)
    ? refreshedQuote
    : initialQuote
  const quoteTime = quote?.observedAt
  const quoteTitle = quoteTime == null ? "CoinGecko SOL price timestamp unavailable"
    : `CoinGecko SOL price · ${date.format(new Date(quoteTime * 1000))} UTC${Math.max(viewedAt, checkedAt) - quoteTime > 15 * 60 ? " · Stale" : ""}`

  return (
    <header className="oris-header">
      <div className="nav">
        <Link href="/" aria-label="Oris home">
          <img className="brand" src="/branding/tandem/oris-lockup.svg" alt="Oris" width="102" height="27" />
        </Link>
        <nav className="tabs" aria-label="Primary" data-glass-host="">
          <GlassLayer tint={0.64} blur={10} optics={navGlass} swell={false} />
          <NavGlassThumb activePath={pathname} />
          {pages.map(({ href, label, Icon }) => (
            <Link key={href} className="navbtn" href={href} prefetch={href === "/traders" ? false : undefined}
              aria-current={pathname === href ? "page" : undefined}>
              <Icon size={17} aria-hidden="true" />{label}
            </Link>
          ))}
          {/* White lettering is clipped to the moving lens. Only the links above are interactive. */}
          <span className="nav-glass-labels" aria-hidden="true" data-glass-skip="">
            {pages.map(({ href, label, Icon }) => (
              <span className="navbtn" key={href}><Icon size={17} aria-hidden="true" />{label}</span>
            ))}
          </span>
        </nav>
        <span className="sol-price" title={quoteTitle}>
          <img src="/icons/tokens/sol.png" alt="Solana" width="19" height="19" />
          <span>{quote ? usd.format(Number(quote.usd)) : "—"}</span>
        </span>
      </div>
    </header>
  )
}
