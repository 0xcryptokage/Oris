import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { forecastDuration, readForecastInputs } from "../../frontend/lib/forecast-data.ts"
import { lockForecast } from "./forecast-model.mjs"

const api = "http://127.0.0.1:8080"
const socketUrl = "wss://ws-feed.exchange.coinbase.com"
const directory = new URL("../data/forecast-win-rate/", import.meta.url)
const stateFile = new URL("run.json", directory)
const reportFile = new URL("index.html", directory)
const pidFile = new URL("tracker.pid", directory)
const activeSpan = 8 * 60 * 60_000
const quoteTimeout = 15_000
const clock = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
})

export function scoreDirection(open, predicted, close) {
  const prediction = Math.sign(predicted - open)
  const actual = Math.sign(close - open)
  if (prediction === 0 || actual === 0) return "tie"
  return prediction === actual ? "win" : "loss"
}

function readRun() {
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"))
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    return null
  }
}

function atomicWrite(file, contents) {
  const temporary = new URL(file.href + ".tmp")
  writeFileSync(temporary, contents, { mode: 0o600 })
  renameSync(temporary, file)
}

function tally(windows) {
  const wins = windows.filter((window) => window.result === "win").length
  const losses = windows.filter((window) => window.result === "loss").length
  const ties = windows.filter((window) => window.result === "tie").length
  const skipped = windows.filter((window) => window.result === "unscored").length
  return { wins, losses, ties, skipped, rate: wins + losses ? (100 * wins / (wins + losses)).toFixed(1) + "%" : "—" }
}

function save(run) {
  const { wins, losses, ties, skipped, rate } = tally(run.windows)
  atomicWrite(stateFile, JSON.stringify(run, null, 2) + "\n")
  const latest = run.windows.at(-1)
  const status = run.status === "running"
    ? run.active ? `Next result at ${clock.format(run.active.end)} Toronto time` : "Waiting for the next forecast"
    : "Tracking ended"
  const rows = run.windows.slice().reverse().map((window) =>
    `<tr><td>${clock.format(window.start)}</td><td>${window.direction}</td><td>${window.result}</td></tr>`,
  ).join("")
  atomicWrite(reportFile, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${run.status === "running" ? '<meta http-equiv="refresh" content="15">' : ""}<title>Oris · Private forecast results</title>
<style>
body{font:16px system-ui,sans-serif;color:#512038;background:#fff5ef;margin:0;padding:28px}
main{max-width:680px;margin:4vh auto}h1{font-size:clamp(26px,5vw,40px);margin:0 0 10px}
p{color:#755563;margin:8px 0}.scores{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:20px 0}
.scores div,table{background:white;border:1px solid #ead9d1;border-radius:14px;padding:12px}
.scores strong{display:block;font-size:clamp(23px,5vw,36px);margin-top:4px;font-variant-numeric:tabular-nums}
table{width:100%;text-align:left;border-spacing:0;margin-top:18px}th,td{padding:7px 9px}td{border-top:1px solid #ead9d1}td:last-child{text-transform:capitalize}
</style></head><body><main>
<h1>BTC Forecast results</h1><p>${status}</p>
<div class="scores"><div>Win rate<strong>${rate}</strong></div><div>Wins<strong>${wins}</strong></div><div>Losses<strong>${losses}</strong></div></div>
<p>${ties} ties · ${skipped} unscored${run.status === "running" ? ` · Run ends ${clock.format(run.endsAt)} Toronto time` : ""}</p>
${latest ? `<table><thead><tr><th>Window start</th><th>Call</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table>` : ""}
</main></body></html>\n`)
}

function claimPid() {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  try {
    writeFileSync(pidFile, String(process.pid), { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (error.code !== "EEXIST") throw error
    const pid = Number(readFileSync(pidFile, "utf8"))
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0)
        throw new Error(`Forecast tracker is already running under PID ${pid}`)
      } catch (check) {
        if (check.code !== "ESRCH") throw check
      }
    }
    unlinkSync(pidFile)
    writeFileSync(pidFile, String(process.pid), { flag: "wx", mode: 0o600 })
  }
}

async function track() {
  const previous = readRun()
  claimPid()
  process.once("exit", () => unlinkSync(pidFile))
  const now = Date.now()
  const run = previous?.status === "running" && previous.endsAt > now
    ? previous
    : { status: "running", startedAt: now, endsAt: now + activeSpan, windows: [], active: null }
  if (run.active) {
    run.windows.push({ ...run.active, result: "unscored" })
    run.active = null
  }
  save(run)
  console.log(`Private forecast tracker running until ${clock.format(run.endsAt)} Toronto time`)

  const stop = new AbortController()
  let poolSwap = null
  let candles = null
  let lastCandleRequest = 0
  let requestingCandles = false
  let lastTrade = null
  let socket
  let reconnect
  let lastMessageAt = 0
  let retryDelay = 1_000

  function finish(status) {
    if (stop.signal.aborted) return
    stop.abort()
    windowTimers()
    socket?.close()
    if (run.active) {
      run.windows.push({ ...run.active, result: "unscored" })
      run.active = null
    }
    run.status = status
    save(run)
    console.log(JSON.stringify(tally(run.windows)))
  }

  async function refreshCandles() {
    const time = Date.now()
    if (stop.signal.aborted || requestingCandles || time - lastCandleRequest < 15_000
      || (run.active && run.active.end - time > 25_000)) return
    requestingCandles = true
    lastCandleRequest = time
    try {
      const response = await fetch(api + "/forecast", {
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(12_000)]),
      })
      if (response.ok) candles = readForecastInputs(await response.json(), Date.now()) ?? candles
    } catch {
      // Keep usable candles while the local market API reconnects.
    } finally {
      requestingCandles = false
    }
  }

  async function poolStream() {
    while (!stop.signal.aborted) {
      try {
        const response = await fetch(api + "/forecast/trades", { signal: stop.signal })
        if (response.ok && response.body) {
          let pending = ""
          for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
            pending += chunk
            let edge
            while ((edge = pending.indexOf("\n\n")) !== -1) {
              const event = pending.slice(0, edge)
              pending = pending.slice(edge + 2)
              const data = event.split("\n").find((line) => line.startsWith("data:"))
              if (!data) continue
              const spot = JSON.parse(data.slice(5)).spot
              if (Number.isFinite(spot?.price) && spot.price > 0 && Number.isSafeInteger(spot.time)) poolSwap = spot
            }
          }
        }
      } catch {
        // Reopen the stream after a local market API restart.
      }
      if (!stop.signal.aborted) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 3_000)
          timer.unref()
        })
      }
    }
  }

  function recordTrade(trade) {
    const prior = lastTrade
    if (prior && (trade.time < prior.time || (trade.time === prior.time && trade.id <= prior.id))) return
    lastTrade = trade
    if (run.active && trade.time > run.active.end) {
      const call = run.active
      const result = prior && prior.time <= call.end && prior.time >= call.start
        ? scoreDirection(call.open, call.predicted, prior.price)
        : "unscored"
      run.windows.push({ ...call, result, settledAt: prior?.time ?? null })
      run.active = null
      save(run)
      console.log(JSON.stringify({ result, ...tally(run.windows) }))
    }

    if (run.active || trade.time + forecastDuration > run.endsAt || !poolSwap || !candles
      || candles.validUntil <= Date.now()) return
    const end = lockForecast({ time: trade.time, price: trade.price }, poolSwap, candles)?.at(-1)
    if (!end) return
    const direction = end.price > trade.price ? "Up" : end.price < trade.price ? "Down" : "Flat"
    run.active = { start: trade.time, end: end.time, open: trade.price, predicted: end.price, direction }
    save(run)
    console.log(`Locked ${direction} call. Scores at ${clock.format(end.time)} Toronto time.`)
  }

  function connect() {
    if (stop.signal.aborted) return
    const current = new WebSocket(socketUrl)
    socket = current
    lastMessageAt = Date.now()
    current.onopen = () => current.send(JSON.stringify({
      type: "subscribe", product_ids: ["BTC-USD"], channels: ["ticker", "heartbeat"],
    }))
    current.onmessage = ({ data }) => {
      if (socket !== current || stop.signal.aborted) return
      lastMessageAt = Date.now()
      let message
      try {
        message = JSON.parse(data)
      } catch {
        return
      }
      if (message?.type !== "ticker" || message.product_id !== "BTC-USD") return
      const trade = { time: Date.parse(message.time), price: Number(message.price), id: message.trade_id }
      if (!Number.isSafeInteger(trade.time) || !Number.isSafeInteger(trade.id)
        || !Number.isFinite(trade.price) || trade.price <= 0) return
      retryDelay = 1_000
      recordTrade(trade)
    }
    current.onerror = () => current.close()
    current.onclose = () => {
      lastTrade = null
      if (stop.signal.aborted) return
      reconnect = setTimeout(connect, retryDelay)
      retryDelay = Math.min(retryDelay * 2, quoteTimeout)
    }
  }

  const candleTimer = setInterval(refreshCandles, 5_000)
  const watchdog = setInterval(() => {
    if (socket && Date.now() - lastMessageAt > quoteTimeout) socket.close()
  }, 1_000)
  const deadline = setTimeout(() => finish("complete"), run.endsAt + quoteTimeout - Date.now())
  function windowTimers() {
    clearTimeout(reconnect)
    clearInterval(candleTimer)
    clearInterval(watchdog)
    clearTimeout(deadline)
  }
  process.on("SIGTERM", () => finish("stopped"))
  process.on("SIGINT", () => finish("stopped"))
  void poolStream()
  void refreshCandles()
  connect()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--status")) {
    const run = readRun()
    if (!run) console.log("No forecast tracking run yet.")
    else console.log(JSON.stringify({ status: run.status, ...tally(run.windows), nextResult: run.active?.end ?? null }, null, 2))
  } else {
    await track()
  }
}
