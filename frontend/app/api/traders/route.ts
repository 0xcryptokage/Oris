import { readLeaderboard } from "../../../lib/market-api"

export async function GET(request: Request) {
  const result = await readLeaderboard(request.signal)
  return Response.json(result, { status: result ? 200 : 503, headers: { "Cache-Control": "no-store" } })
}
