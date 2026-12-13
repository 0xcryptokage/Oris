type ApiToken = { mint: string; symbol: string | null; imageUrl?: string | null }

export type ApiPool = {
  address: string
  dex: string
  base: ApiToken
  quote: ApiToken
  liquidityUsd: string | null
  volume24hUsd: string | null
  swapFeePercent: string | null
  lpFeeRatePercent: string | null
  feeAprPercent: string | null
  feeAprBasis: "volumeEstimate" | "observedRate" | null
  buys24h: number | null
  sells24h: number | null
  uniqueTraders24h: number | null
}

export type MarketSnapshot = {
  source: "coinGecko" | "geckoTerminal"
  trackedPools: number
  markets: {
    fetchedAt: number
    pools: ApiPool[]
    liquidityUsd: string | null
    volume24hUsd: string | null
    venueVolumes: { venue: string; volumeUsd: string }[]
    liquidityHistory: { fetchedAt: number; liquidityUsd: string }[]
  } | null
  sol: { usd: string; observedAt: number | null; fetchedAt: number } | null
  activeLiquidity: {
    refreshIntervalSeconds: number
    refreshing: boolean
    history: {
      fetchedAt: number
      liquidityUsd: string
      scanLimited: boolean
    }[]
  } | null
}

export type Pool = ApiPool & { pair: string }
export type PoolSearchPage = { pools: ApiPool[]; nextPage: number | null }

const tokenIcons: Readonly<Record<string, string>> = {
  So11111111111111111111111111111111111111112: "sol",
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "usdc",
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: "jup",
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: "jitosol",
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: "bonk",
  HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3: "pyth",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "usdt",
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R": "ray",
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: "wif",
  pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn: "pump",
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: "msol",
}

export function tokenIcon(token: ApiToken) {
  const filename = tokenIcons[token.mint]
  return filename ? `/icons/tokens/${filename}.png` : token.imageUrl ?? null
}

export function tokenLabel(token: ApiToken) {
  return token.symbol?.trim() || `${token.mint.slice(0, 4)}…${token.mint.slice(-4)}`
}

export function presentPool(pool: ApiPool): Pool {
  return { ...pool, pair: `${tokenLabel(pool.base)} / ${tokenLabel(pool.quote)}` }
}

export function poolUrl(pool: Pool) {
  return `https://www.geckoterminal.com/solana/pools/${pool.address}`
}
