import { readForecastRound } from "../../../../lib/market-api"

export async function GET(request: Request) {
  const round = await readForecastRound(request.signal)
  return Response.json(round, { status: round ? 200 : 503, headers: { "Cache-Control": "no-store" } })
}
