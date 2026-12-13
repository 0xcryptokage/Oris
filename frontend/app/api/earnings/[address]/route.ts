import { fetchMarket, marketApi } from "../../../../lib/market-api"

export async function GET(request: Request, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    return Response.json(null, { status: 404 })
  }
  const url = new URL(`/earnings/${address}`, marketApi)
  url.search = new URL(request.url).search
  try {
    const response = await fetchMarket(url, AbortSignal.any([request.signal, AbortSignal.timeout(18_000)]))
    return Response.json(response.ok ? await response.json() : null, {
      status: response.status,
      headers: { "Cache-Control": "no-store" },
    })
  } catch {
    return Response.json(null, { status: 503 })
  }
}
