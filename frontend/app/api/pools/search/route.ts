import { fetchMarket, marketApi } from "../../../../lib/market-api"

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const url = new URL("/pools/search", marketApi)
  url.searchParams.set("query", params.get("query") ?? "")
  const page = params.get("page")
  if (page !== null) url.searchParams.set("page", page)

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
