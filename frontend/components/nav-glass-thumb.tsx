"use client"

import { useLayoutEffect, useRef, useState } from "react"
import { SPRINGS, clamp, stepSpring, type Spring } from "./liquid-glass/engine"
import { GlassLayer, type GlassOptics } from "./liquid-glass/glass-layer"

const thumbGlass: GlassOptics = {
  bendMode: "bezel",
  bendDepth: 0.42,
  refraction: 1.35,
  dispersion: 0.12,
  rimShine: 0.36,
  bevel: 0.68,
  inner: 0.25,
  rimWidth: 0.55,
  reflection: 0.42,
  borderColor: "white",
  borderAlpha: 0.18,
  tintColor: "var(--oris-plum)",
  cursorLight: true,
  shadow: 0.36,
}

type ThumbPosition = { center: number; top: number; width: number; height: number }

export function NavGlassThumb({ activePath }: { activePath: string }) {
  const thumbRef = useRef<HTMLSpanElement>(null)
  const syncRef = useRef<((animate: boolean) => void) | null>(null)
  const [moving, setMoving] = useState(false)

  useLayoutEffect(() => {
    const thumb = thumbRef.current
    const nav = thumb?.parentElement
    if (!thumb || !nav) return
    const labels = nav.querySelector<HTMLElement>(".nav-glass-labels")

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)")
    const measureGlass = new Event("glass-measure")
    const center: Spring = { x: 0, v: 0 }
    const width: Spring = { x: 0, v: 0 }
    let target: ThumbPosition | null = null
    let frame = 0
    let lastFrame = 0

    const draw = (position: ThumbPosition) => {
      // The Slide to Confirm thumb widens and flattens in proportion to its speed.
      const speed = clamp(Math.abs(center.v) / (22 * position.height))
      const stretchedWidth = width.x * (1 + 0.2 * speed)
      const stretchedHeight = position.height * (1 - 0.12 * speed)
      const left = center.x - stretchedWidth / 2
      const top = position.top + (position.height - stretchedHeight) / 2
      thumb.style.transform = `translate3d(${left}px, ${top}px, 0)`
      thumb.style.width = `${stretchedWidth}px`
      thumb.style.height = `${stretchedHeight}px`
      if (labels) {
        const right = left + stretchedWidth
        const bottom = top + stretchedHeight
        labels.style.clipPath = `inset(${top}px calc(100% - ${right}px) calc(100% - ${bottom}px) ${left}px round 999px)`
      }
      thumb.dispatchEvent(measureGlass)
    }

    const advance = (now: number) => {
      frame = 0
      if (!target) return
      const elapsed = clamp((now - lastFrame) / 1000, 0, 0.05)
      lastFrame = now
      const centerMoving = stepSpring(center, target.center, SPRINGS.slide, elapsed)
      const widthMoving = stepSpring(width, target.width, SPRINGS.slide, elapsed)
      draw(target)
      if (centerMoving || widthMoving) {
        frame = requestAnimationFrame(advance)
      } else {
        setMoving(false)
        sync(false)
      }
    }

    const sync = (animate: boolean) => {
      const link = nav.querySelector<HTMLAnchorElement>('a[aria-current="page"]')?.getBoundingClientRect()
      if (!link?.width || !link.height) {
        cancelAnimationFrame(frame)
        frame = 0
        target = null
        delete nav.dataset.navThumb
        setMoving(false)
        return
      }

      const bar = nav.getBoundingClientRect()
      const next = {
        center: link.left - bar.left + link.width / 2,
        top: link.top - bar.top,
        width: link.width,
        height: link.height,
      }
      const unchanged = target?.center === next.center && target.top === next.top && target.width === next.width && target.height === next.height
      if (unchanged && (animate || !frame)) return

      const travel = animate && !reducedMotion.matches && target !== null
      target = next
      nav.dataset.navThumb = ""

      if (travel) {
        setMoving(true)
        if (!frame) {
          lastFrame = performance.now()
          frame = requestAnimationFrame(advance)
        }
        return
      }

      cancelAnimationFrame(frame)
      frame = 0
      center.x = next.center
      width.x = next.width
      center.v = width.v = 0
      draw(next)
      setMoving(false)
    }

    const resize = () => sync(false)
    const observer = new ResizeObserver(() => {
      if (!frame) resize()
    })
    observer.observe(nav)
    nav.querySelectorAll("a").forEach((link) => observer.observe(link))
    window.addEventListener("resize", resize)
    reducedMotion.addEventListener("change", resize)
    syncRef.current = sync
    sync(false)

    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener("resize", resize)
      reducedMotion.removeEventListener("change", resize)
      delete nav.dataset.navThumb
      syncRef.current = null
    }
  }, [])

  useLayoutEffect(() => {
    syncRef.current?.(true)
  }, [activePath])

  return (
    <span ref={thumbRef} className="nav-glass-thumb" aria-hidden="true" data-glass-host="" data-moving={moving ? "" : undefined}>
      <GlassLayer backdrop=".tabs" except=".navbtn" tint={moving ? 0.87 : 0.96} blur={3} optics={thumbGlass} swell={false} />
    </span>
  )
}
