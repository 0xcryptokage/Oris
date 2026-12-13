import { createRoot } from "react-dom/client"
import { SolanaTvlChart, type TvlSample } from "./solana-tvl-chart"

const host = document.getElementById("tvl-chart")
if (host?.dataset.samples) {
  const data: TvlSample[] = JSON.parse(host.dataset.samples)
  createRoot(host).render(<SolanaTvlChart data={data} />)
}
