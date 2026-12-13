import type { Pool } from "./explore-data"

export type EarningsPeriod = 1 | 7 | 30
export const earningsPeriods: readonly EarningsPeriod[] = [1, 7, 30]
export const periodNames = { 1: "Past 24 hours", 7: "Past 7 days", 30: "Past 30 days" }
export const calculateEarningsLabel = "Calculate potential earnings"

const feeMoney = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
const wholeMoney = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })
const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" })

type Label = {
  text: string
  x: number
  y: number
  size: number
  weight: number
  color: string
  maxWidth: number
  align?: "center" | "right"
  screenOffset?: number
}

export type EarningsSubject = { kind: "pool"; pool: Pool } | { kind: "copyTrade"; wallet: string; asOf: number; initialPeriod: EarningsPeriod }
export type HistoricalEstimate = {
  amountUsd: string
  asOf: number
} & (
  | { basis: "volumeEstimate" | "observedLpFees"; liquidityAsOf: number }
  | { basis: "copyTrade"; matchedSales: number }
)

export const copyTradeLabel = "Estimate copy-trade PnL"
export const copyTradeMethod = "Each copied buy uses 10% of available USD cash. Results count matched sales at the wallet’s recorded prices. Open positions, network fees and additional slippage are excluded."

const attribution = "Powered by CoinGecko"

export function makeEarningsCard(subject: EarningsSubject, deposit: number, period: EarningsPeriod, result?: HistoricalEstimate | null) {
  const isCopy = subject.kind === "copyTrade"
  const headline = isCopy ? "Estimated realized copy PnL" : "Estimated trading fees"
  const item = isCopy ? `${subject.wallet.slice(0, 6)}…${subject.wallet.slice(-4)}` : subject.pool.pair
  const venue = isCopy ? "Solana wallet" : subject.pool.dex
  const fee = result ? Number(result.amountUsd) : null
  const amount = fee === null
    ? result === undefined ? "Calculating…" : "Estimate unavailable"
    : fee < 0 ? fee > -0.005 ? "<−$0.01" : feeMoney.format(fee)
    : fee > 0 && fee < 0.005 ? "<+$0.01" : `${isCopy && fee === 0 ? "" : "+"}${feeMoney.format(fee)}`
  const depositText = (Number.isInteger(deposit) ? wholeMoney : feeMoney).format(deposit)
  const compactDeposit = depositText.length > 22 ? `$${deposit.toExponential(3)}` : depositText.replaceAll(",", "")
  const asOf = result ? `${date.format(result.asOf * 1000)} · ${time.format(result.asOf * 1000)} UTC` : ""
  const periodText = periodNames[period]
  const estimate = fee === null ? amount : `${amount} ${headline.toLowerCase()}`
  const method = isCopy ? copyTradeMethod
    : `${result?.basis === "observedLpFees" ? "Observed LP fees" : "Historical volume at the current LP fee rate"}, using current liquidity and a pool-wide share.`
  const description = `${item} · ${venue}. ${estimate} on a hypothetical ${depositText} deposit. ${periodText}.${result ? ` ${method} Period ending ${asOf}.` : ""}`
  const labels: Label[] = [
    { text: periodText, x: 402, y: 37, size: 14, weight: 600, color: "#fff2ed", maxWidth: 90, align: "center", screenOffset: -36.5 },
    { text: headline, x: 25, y: 111, size: 17, weight: 400, color: "#ffcec7", maxWidth: 260 },
    { text: amount, x: 22, y: 178, size: fee === null ? 24 : 72, weight: 700, color: fee === null || (isCopy && fee === 0) ? "#fff7f2" : fee < 0 ? "#ffb2b2" : "#91e6aa", maxWidth: 282 },
    { text: `${compactDeposit} ${isCopy ? "starting balance" : "liquidity provided"}`, x: 26, y: 217, size: 19, weight: 400, color: "#fff1e9", maxWidth: 282 },
    { text: item, x: 25, y: 284, size: 23, weight: 700, color: "#512038", maxWidth: 225 },
    { text: result?.basis === "copyTrade" && result.matchedSales === 0 ? "No matched sales" : venue, x: 25, y: 304, size: 16, weight: 400, color: "#734054", maxWidth: 210 },
    { text: asOf, x: 25, y: 323, size: 13, weight: 400, color: "#734054", maxWidth: 211 },
    { text: result ? attribution : "", x: 455, y: 323, size: 12, weight: 400, color: "#734054", maxWidth: 156, align: "right" },
  ]
  const shareText = isCopy
    ? `My estimated realized PnL is ${amount} if I copied ${item} on Solana with ${depositText}. ${periodText}.`
    : `My estimated earnings are ${amount} if I supplied ${depositText} to ${item.replace(/\s*\/\s*/g, "/")} on ${venue}.`
  const shareUrl = new URL("https://x.com/intent/tweet")
  shareUrl.searchParams.set("text", shareText)
  return { fee, description, labels, shareText, shareUrl: shareUrl.href }
}

export function fitCardLabels(labels: Label[]) {
  const measure = document.createElement("canvas").getContext("2d")
  if (!measure) return labels
  return labels.map((label) => {
    measure.font = `${label.weight} ${label.size}px Sora`
    const width = measure.measureText(label.text).width
    return width > label.maxWidth ? { ...label, size: label.size * (label.maxWidth / width) } : label
  })
}

export async function createEarningsImages(artwork: SVGSVGElement, labels: Label[]) {
  const background = artwork.cloneNode(true) as SVGSVGElement
  background.querySelector("[data-card-labels]")?.remove()
  const badge = background.querySelector("[data-period-badge]")
  badge?.setAttribute("x", "348")
  badge?.setAttribute("width", "109")
  for (const ring of background.querySelectorAll("[data-earnings-ring]")) {
    ring.removeAttribute("style")
    ring.removeAttribute("stroke-dasharray")
    ring.removeAttribute("stroke-dashoffset")
    ring.setAttribute("stroke", "#703451")
  }

  const image = new Image()
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(background))
  await image.decode()

  const canvas = document.createElement("canvas")
  canvas.width = 1440
  canvas.height = 1008
  const context = canvas.getContext("2d")
  if (!context) throw new Error("Couldn’t render the card image.")
  context.scale(3, 3)
  context.fillStyle = "#fff7f2"
  context.fillRect(0, 0, 480, 336)
  context.beginPath()
  context.roundRect(0, 0, 480, 336, 25)
  context.clip()
  context.drawImage(image, 0, 0, 480, 336)

  for (const line of labels) {
    context.font = `${line.weight} ${line.size}px Sora`
    context.textAlign = line.align ?? "left"
    context.fillStyle = line.color
    context.fillText(line.text, line.x, line.y)
  }

  const encode = (type: "image/jpeg" | "image/png") => new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, type, 0.94)
  })
  const [jpeg, png] = await Promise.all([encode("image/jpeg"), encode("image/png")])
  if (!jpeg) throw new Error("Couldn’t encode the card image.")
  return { jpeg, png }
}
