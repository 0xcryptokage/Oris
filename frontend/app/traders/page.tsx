import { Traders } from "../../components/traders"
import { readLeaderboard } from "../../lib/market-api"

export const dynamic = "force-dynamic"
export const metadata = { title: "Top Solana traders | Oris" }

export default async function TradersPage() {
  return <Traders initialBoard={await readLeaderboard()} />
}
