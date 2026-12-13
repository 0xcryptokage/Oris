"use client"

import * as React from "react"
import { Area, AreaChart, ReferenceLine, XAxis, YAxis } from "recharts"

import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "./ui/chart"

export type TvlSample = { day: string; tvl: number; timestamp?: number }

const chartConfig = {
  tvl: { label: "Liquidity", color: "var(--tvl-line)" },
} satisfies ChartConfig
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 })

export function SolanaTvlChart({ data }: { data: TvlSample[] }) {
  const gradient = React.useId()
  const values = data.map((point) => point.tvl)
  const low = Math.min(...values)
  const high = Math.max(...values)
  const padding = Math.max((high - low) * 0.1, high * 0.01, 0.000001)
  const floor = Math.max(0, low - padding)
  const ceiling = high + padding
  const gridLevels = Array.from({ length: 5 }, (_, i) => floor + ((ceiling - floor) * (i + 1)) / 6)
  const useTimeAxis = data.length > 1 && data.every(point => point.timestamp !== undefined)
  return (
    <ChartContainer config={chartConfig} initialDimension={{ width: 320, height: 118 }}>
      <AreaChart accessibilityLayer data={data} margin={{ top: 8, right: 2, bottom: 3, left: 2 }}>
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--color-tvl)" stopOpacity={0.34} />
            <stop offset="100%" stopColor="var(--color-tvl)" stopOpacity={0.015} />
          </linearGradient>
        </defs>
        {useTimeAxis
          ? <XAxis dataKey="timestamp" type="number" domain={["dataMin", "dataMax"]} hide />
          : <XAxis dataKey="day" hide />}
        <YAxis domain={[floor, ceiling]} hide />
        {gridLevels.map((tvl) => <ReferenceLine key={tvl} y={tvl} stroke="var(--tvl-grid)" />)}
        <ChartTooltip
          cursor={{ stroke: "var(--tvl-tick)", strokeDasharray: "4 4" }}
          isAnimationActive={false}
          content={
            <ChartTooltipContent
              className="tvl-tooltip"
              labelFormatter={useTimeAxis ? (_, payload) => payload[0]?.payload.day : undefined}
              formatter={(value) => <strong>{usd.format(Number(value) * 1_000_000)}</strong>}
            />
          }
        />
        <Area
          dataKey="tvl"
          type="linear"
          stroke="var(--color-tvl)"
          strokeWidth={2}
          strokeLinejoin="round"
          fill={`url(#${gradient})`}
          fillOpacity={1}
          dot={data.length === 1 ? { r: 3.5, fill: "var(--color-tvl)" } : false}
          activeDot={{ r: 3.5, stroke: "var(--tvl-surface)", strokeWidth: 1.5 }}
          isAnimationActive={false}
        />
      </AreaChart>
    </ChartContainer>
  )
}
