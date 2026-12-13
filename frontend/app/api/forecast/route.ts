import { fetchMarket } from "../../../lib/market-api"

export async function GET(request: Request) {
  try {
    const response = await fetchMarket("/forecast", AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]))
    return Response.json(response.ok ? await response.json() : null, { status: response.status })
  } catch {
    return Response.json(null, { status: 503 })
  }
}
