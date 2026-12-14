const titles = {
  forecast: "BTC Forecast",
  traders: "Top Solana traders",
  pools: "Find liquidity pool",
}

const messages = {
  forecast: "Loading Bitcoin forecast",
  traders: "Loading leaderboard",
  pools: "Loading liquidity pools",
}

export function MarketPageLoading({ page }: { page: keyof typeof titles }) {
  const forecast = page === "forecast"

  return (
    <main className={forecast ? "main btc-page" : "main"}>
      <div className={forecast ? "btc-intro" : "intro"}>
        <div className="market-loading-title">
          {forecast && <img className="btc-symbol" src="/icons/tokens/btc.png" alt="" width="48" height="48" />}
          <h1>{titles[page]}</h1>
          <span className="btc-price-loading" role="status">
            <span className="sr-only">{messages[page]}</span>
          </span>
        </div>
      </div>
    </main>
  )
}
