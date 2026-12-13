"use client"

import { GlassLayer, type GlassOptics } from "./liquid-glass/glass-layer"

const panelGlass: GlassOptics = {
  bendMode: "bezel",
  bendDepth: 0.07,
  refraction: 1.1,
  dispersion: 0.08,
  rimShine: 0.55,
  bevel: 0.25,
  rimWidth: 0.3,
  inner: 0.1,
  reflection: 0.03,
  fresnel: 0.28,
  caustic: 0.35,
  mirror: 0,
  borderColor: "white",
  borderAlpha: 0.88,
  cursorLight: false,
  shadow: 0,
  dark: {
    tintColor: "var(--oris-plum)",
    tint: 0.12,
    borderColor: "var(--oris-peach)",
    borderAlpha: 0.18,
  },
}

export function GlassPanelBackdrop({ tone = "light" }: { tone?: "light" | "dark" }) {
  return (
    <div className="glass-panel-backdrop" data-tone={tone} aria-hidden="true">
      <div className="glass-panel-surface" data-glass-host="">
        <GlassLayer backdrop=".glass-panel-backdrop" tint={0.22} blur={6} optics={panelGlass} swell={false} />
      </div>
    </div>
  )
}
