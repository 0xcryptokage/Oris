import { readMarket } from "../../../lib/market-api"

export async function GET() {
  const snapshot = await readMarket()
  return Response.json(snapshot?.sol ?? null, {
    headers: { "Cache-Control": "no-store" },
  })
}
