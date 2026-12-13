import { Explore } from "../../components/explore"
import { readMarket } from "../../lib/market-api"

export const dynamic = "force-dynamic"
export const metadata = { title: "Pools · Oris" }

export default async function ExplorePage() {
  const snapshot = await readMarket()
  return <Explore snapshot={snapshot} viewedAt={Math.floor(Date.now() / 1000)} />
}
