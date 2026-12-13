import { readForecastBootstrap } from "../../../../lib/market-api"

export async function GET(request: Request) {
  const snapshot = await readForecastBootstrap(request.signal)
  return Response.json(snapshot, { status: snapshot ? 200 : 503, headers: { "Cache-Control": "no-store" } })
}
