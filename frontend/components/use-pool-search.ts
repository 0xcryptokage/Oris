"use client"

import { useEffect, useState } from "react"

import type { ApiPool, PoolSearchPage } from "../lib/explore-data"

type SearchResult = {
  query: string
  page: number
  attempt: number
  pools: ApiPool[]
  nextPage: number | null
  error: boolean
}

export function usePoolSearch() {
  const [text, setText] = useState("")
  const [page, setPage] = useState(1)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<SearchResult>()
  const query = text.trim()
  const active = result?.query === query ? result : undefined
  const pending = Boolean(query && (active?.page !== page || active.attempt !== attempt))

  function setSearch(text: string) {
    if (text.trim() !== query) {
      setPage(1)
      setAttempt(0)
      setResult(undefined)
    }
    setText(text)
  }

  useEffect(() => {
    if (!query) return
    const abort = new AbortController()
    async function search() {
      const params = new URLSearchParams({ query, page: String(page) })
      try {
        const response = await fetch(`/api/pools/search?${params}`, { signal: abort.signal })
        if (!response.ok) throw new Error("Pool search failed")
        const next: PoolSearchPage = await response.json()
        if (abort.signal.aborted) return
        setResult((previous) => {
          const existing = page > 1 && previous?.query === query ? previous.pools : []
          const pools = new Map(existing.map(pool => [pool.address, pool]))
          for (const pool of next.pools) pools.set(pool.address, pool)
          return {
            query, page, attempt,
            pools: [...pools.values()],
            nextPage: next.nextPage,
            error: false,
          }
        })
      } catch {
        if (!abort.signal.aborted) {
          setResult(previous => ({
            query, page, attempt,
            pools: previous?.query === query ? previous.pools : [],
            nextPage: null,
            error: true,
          }))
        }
      }
    }
    const debounce = window.setTimeout(search, page === 1 && attempt === 0 ? 300 : 0)
    return () => {
      abort.abort()
      window.clearTimeout(debounce)
    }
  }, [query, page, attempt])

  return {
    text,
    query,
    setSearch,
    pools: active?.pools ?? [],
    pending,
    error: Boolean(!pending && active?.error),
    hasMore: active?.nextPage != null,
    loadMore: () => {
      if (!pending && active?.nextPage != null) setPage(active.nextPage)
    },
    retry: () => setAttempt(current => current + 1),
  }
}
