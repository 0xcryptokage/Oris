import { BitcoinForecast } from "../components/bitcoin-forecast"
import { readForecastBootstrap } from "../lib/market-api"

export const dynamic = "force-dynamic"

export default async function Home() {
  const snapshot = await readForecastBootstrap()
  return <BitcoinForecast viewedAt={Date.now()} snapshot={snapshot} />
}
