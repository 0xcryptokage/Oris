import { fetchMarket } from "../../../../lib/market-api"

export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  try {
    const upstream = await fetchMarket("/forecast/trades", request.signal)
    if (!upstream.ok) return new Response(null, { status: upstream.status })
    return new Response(upstream.body, {
      headers: {
        "Cache-Control": "no-cache, no-transform",
        "Content-Type": "text/event-stream",
        "X-Accel-Buffering": "no",
      },
    })
  } catch {
    return new Response(null, { status: 503 })
  }
}
