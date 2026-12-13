import type { Metadata } from "next"
import type { ReactNode } from "react"
import { OrisHeader } from "../components/oris-header"
import { readMarket } from "../lib/market-api"
import "./globals.css"

export const metadata: Metadata = {
  title: "BTC Forecast · Oris",
  description: "Follow Bitcoin’s live USD price and five-minute forecast.",
  icons: { icon: "/branding/tandem/oris-symbol.svg" },
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const market = await readMarket()
  return (
    <html lang="en">
      {/* Browser extensions can add attributes to the body before hydration. */}
      <body suppressHydrationWarning>
        <OrisHeader initialQuote={market?.sol} viewedAt={Math.floor(Date.now() / 1000)} />
        {children}
      </body>
    </html>
  )
}
