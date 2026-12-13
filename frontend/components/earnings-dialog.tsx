"use client"

import { animate, stagger, svg } from "animejs"
import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react"

import {
  calculateEarningsLabel,
  copyTradeLabel,
  copyTradeMethod,
  createEarningsImages,
  earningsPeriods,
  fitCardLabels,
  makeEarningsCard,
  type EarningsPeriod,
  type EarningsSubject,
  type HistoricalEstimate,
} from "../lib/earnings-card"
import { EarningsArtwork } from "./earnings-artwork"

type Card = ReturnType<typeof makeEarningsCard>
type CardImage =
  | { card: Card; labels: Card["labels"]; jpeg: Blob; png: Blob | null }
  | { card: Card; labels: Card["labels"]; error: string }

const presets = [500, 1000, 2500]
const periodOptions = { 1: "24 hours", 7: "7 days", 30: "30 days" }

export function EarningsDialog({ subject, onClose }: { subject: EarningsSubject; onClose: () => void }) {
  const isCopy = subject.kind === "copyTrade"
  const initialPeriod = isCopy ? subject.initialPeriod : 7
  const address = isCopy ? subject.wallet : subject.pool.address
  const settingsLabel = isCopy ? copyTradeLabel : calculateEarningsLabel
  const dialogRef = useRef<HTMLDialogElement>(null)
  const artworkRef = useRef<SVGSVGElement>(null)
  const customizeRef = useRef<HTMLButtonElement>(null)
  const depositRef = useRef<HTMLInputElement>(null)
  const shareRef = useRef<HTMLButtonElement>(null)
  const shareOptionsRef = useRef<HTMLDivElement>(null)
  const shareOnXRef = useRef<HTMLAnchorElement>(null)
  const [deposit, setDeposit] = useState(1000)
  const [period, setPeriod] = useState<EarningsPeriod>(initialPeriod)
  const [draftDeposit, setDraftDeposit] = useState("1000")
  const [draftPeriod, setDraftPeriod] = useState<EarningsPeriod>(initialPeriod)
  const [editing, setEditing] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [image, setImage] = useState<CardImage | null>(null)
  const [downloaded, setDownloaded] = useState(false)
  const [shareStatus, setShareStatus] = useState("")
  const [estimate, setEstimate] = useState<{ request: string; result: HistoricalEstimate | null }>()
  const query = `deposit=${deposit.toFixed(2)}&days=${period}`
  const request = isCopy ? `/api/traders/${address}/estimate?${query}&as_of=${subject.asOf}` : `/api/earnings/${address}?${query}`
  const result = estimate?.request === request ? estimate.result : undefined
  const card = useMemo(() => makeEarningsCard(subject, deposit, period, result), [subject, deposit, period, result])
  const filename = `oris-${isCopy ? "copy-" : ""}${address}-${period}d.jpg`
  const currentImage = image?.card === card ? image : null
  const labels = currentImage?.labels ?? card.labels
  const cardImages = currentImage && "jpeg" in currentImage ? currentImage : null
  const imageError = currentImage && "error" in currentImage ? currentImage.error : ""

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
  }, [])

  useEffect(() => {
    const abort = new AbortController()
    async function loadEstimate() {
      try {
        const response = await fetch(request, { signal: abort.signal })
        const result: HistoricalEstimate | null = response.ok ? await response.json() : null
        if (!abort.signal.aborted) setEstimate({ request, result })
      } catch {
        if (!abort.signal.aborted) setEstimate({ request, result: null })
      }
    }
    void loadEstimate()
    return () => abort.abort()
  }, [request])

  useEffect(() => {
    const svgElement = artworkRef.current
    if (!svgElement) return
    const media = matchMedia("(prefers-reduced-motion: reduce)")
    if (media.matches) return

    const rings = svgElement.querySelectorAll("[data-earnings-ring]")
    const intro = animate(svg.createDrawable(rings, 0.5, 0.5), {
      draw: ["0.5 0.5", "0 1"],
      stroke: ["#e5a7aa", "#703451"],
      delay: stagger(140),
      duration: 1050,
      ease: "inOutSine",
    })
    const finishIfReduced = () => { if (media.matches) intro.complete() }
    media.addEventListener("change", finishIfReduced)
    return () => {
      media.removeEventListener("change", finishIfReduced)
      intro.revert()
    }
  }, [])

  useEffect(() => {
    const artwork = artworkRef.current
    if (!artwork || card.fee === null) return

    let active = true
    let fitted = card.labels
    async function prepareImage(svgElement: SVGSVGElement) {
      try {
        await document.fonts.ready
        if (!active) return
        fitted = fitCardLabels(card.labels)
        const images = await createEarningsImages(svgElement, fitted)
        if (active) setImage({ card, labels: fitted, ...images })
      } catch {
        if (active) setImage({ card, labels: fitted, error: "Couldn’t prepare the card image." })
      }
    }

    void prepareImage(artwork)
    return () => { active = false }
  }, [card])

  useEffect(() => {
    if (editing) {
      depositRef.current?.focus()
      depositRef.current?.select()
    } else {
      customizeRef.current?.focus({ preventScroll: true })
    }
  }, [editing])

  useEffect(() => {
    if (sharing) shareOnXRef.current?.focus({ preventScroll: true })
  }, [sharing])

  function customize() {
    setSharing(false)
    setDraftDeposit(String(deposit))
    setDraftPeriod(period)
    setEditing(true)
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const amount = depositRef.current?.valueAsNumber
    if (amount === undefined || !Number.isFinite(amount) || amount <= 0) return
    setDeposit(amount)
    setPeriod(draftPeriod)
    setDownloaded(false)
    setShareStatus("")
    setEditing(false)
  }

  function closeShareMenu() {
    setSharing(false)
    shareRef.current?.focus({ preventScroll: true })
  }

  function downloadCard() {
    if (!cardImages) return
    const url = URL.createObjectURL(cardImages.jpeg)
    const link = document.createElement("a")
    link.href = url
    link.download = filename
    dialogRef.current?.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
    setDownloaded(true)
    closeShareMenu()
  }

  async function shareOnX(event: MouseEvent<HTMLAnchorElement>) {
    if (!cardImages) return
    event.preventDefault()
    setShareStatus("")
    const file = new File([cardImages.jpeg], filename, { type: "image/jpeg" })
    const files = [file]

    if (matchMedia("(pointer: coarse)").matches && navigator.share && navigator.canShare?.({ files })) {
      try {
        await navigator.share({ files, text: card.shareText })
        closeShareMenu()
        return
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return
      }
    }

    try {
      if (!cardImages.png || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
        throw new Error("Image clipboard unavailable")
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": cardImages.png })])
      setShareStatus("Image copied. Paste it into your X draft.")
      closeShareMenu()
    } catch {
      downloadCard()
    }

    const draft = window.open("about:blank", "_blank")
    if (draft) {
      draft.opener = null
      draft.location.href = card.shareUrl
    } else {
      window.location.assign(card.shareUrl)
    }
  }

  return (
    <dialog
      id="earnings"
      ref={dialogRef}
      aria-label={editing ? settingsLabel : isCopy ? "Copy-trade PnL" : "Pool earnings"}
      onClose={onClose}
      onCancel={(event) => {
        if (sharing) {
          event.preventDefault()
          closeShareMenu()
        } else if (editing) {
          event.preventDefault()
          setEditing(false)
        }
      }}
      onClick={(event) => {
        const target = event.target as Node
        if (target === event.currentTarget) {
          event.currentTarget.close()
        } else if (sharing && !shareOptionsRef.current?.contains(target) && !shareRef.current?.contains(target)) {
          closeShareMenu()
        }
      }}
    >
      <div id="earnings-view" hidden={editing}>
        <figure id="earnings-art">
          <EarningsArtwork artworkRef={artworkRef} description={card.description}>
            {labels.map((label, index) => (
              <text
                key={index}
                x={label.x + (label.screenOffset ?? 0)}
                y={label.y}
                fontFamily="Sora, sans-serif"
                fontWeight={label.weight}
                fontSize={label.size}
                fill={label.color}
                textAnchor={label.align === "center" ? "middle" : label.align === "right" ? "end" : "start"}
              >{label.text}</text>
            ))}
          </EarningsArtwork>
        </figure>

        <button ref={customizeRef} type="button" className="earnings-icon" id="earnings-custom" aria-label={settingsLabel} title={settingsLabel} aria-controls="earnings-form" onClick={customize}>
          <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M4 7h9m4 0h3M4 17h3m4 0h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" />
          </svg>
        </button>
        <button ref={shareRef} type="button" className="earnings-icon" id="earnings-share" aria-label="Share card" title="Share card" aria-expanded={sharing} aria-controls="earnings-share-options" disabled={!cardImages} onClick={() => {
          setShareStatus("")
          setSharing((open) => !open)
        }}>
          <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 15V3m-4 4 4-4 4 4M5 13v7h14v-7" />
          </svg>
        </button>
        <div id="earnings-share-options" ref={shareOptionsRef} role="group" aria-label="Share options" hidden={!sharing}>
          <a ref={shareOnXRef} href={card.shareUrl} target="_blank" rel="noopener noreferrer" onClick={shareOnX}>Share on X</a>
          <button type="button" onClick={downloadCard}>Download JPG</button>
        </div>
      </div>

      <form id="earnings-form" hidden={!editing} onSubmit={apply}>
        <h2>{settingsLabel}</h2>
        {isCopy && <p className="copy-trade-method">{copyTradeMethod}</p>}
        <label htmlFor="earnings-deposit">{isCopy ? "Starting balance" : "Deposit"}</label>
        <div className="deposit-input">
          <span aria-hidden="true">$</span>
          <input id="earnings-deposit" ref={depositRef} type="number" value={draftDeposit} min="0.01" step="0.01" required inputMode="decimal" onChange={(event) => setDraftDeposit(event.currentTarget.value)} />
          <small>USD</small>
        </div>
        <div className="earnings-presets" aria-label="Quick deposit amounts">
          {presets.map((preset) => (
            <button key={preset} type="button" onClick={() => {
              setDraftDeposit(String(preset))
              depositRef.current?.focus({ preventScroll: true })
            }}>${preset.toLocaleString("en-US")}</button>
          ))}
        </div>
        <fieldset>
          <legend>Period</legend>
          <div className="earnings-periods">
            {earningsPeriods.map((days) => (
              <label key={days}>
                <input type="radio" name="period" value={days} checked={draftPeriod === days} onChange={() => setDraftPeriod(days)} />
                <span>{periodOptions[days]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="earnings-actions">
          <button className="earnings-quiet" type="button" onClick={() => setEditing(false)}>Cancel</button>
          <button className="earnings-primary" type="submit">Apply</button>
        </div>
      </form>
      <p id="earnings-status" role="status">{imageError || shareStatus}</p>
      <p className="sr-only" role="status">{card.description}</p>
      <p className="sr-only" role="status">{downloaded ? "JPG download started." : ""}</p>
    </dialog>
  )
}
