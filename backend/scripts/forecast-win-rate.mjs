import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { forecastDuration } from "../../frontend/lib/forecast-data.ts"

const api = "http://127.0.0.1:8080"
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

// Follow the server's locked forecast and the next Coinbase opening. The
// optional private report must never make a second, independently timed call.
export function observeRound(run, round) {
  if (!round || !Number.isSafeInteger(round.startsAt) || round.startsAt % forecastDuration !== 0
    || round.endsAt !== round.startsAt + forecastDuration) return false
  const { startsAt, endsAt, forecast, openingPrice } = round
  let changed = false
  if (run.active && startsAt >= run.active.end) {
    const matched = startsAt === run.active.end
    if (matched && !(Number.isFinite(openingPrice) && openingPrice > 0)) return false
    const call = run.active
    const result = matched ? scoreDirection(call.open, call.predicted, openingPrice) : "unscored"
    run.windows.push({ ...call, result, settledAt: matched ? startsAt : null })
    run.active = null
    changed = true
  }
  if (run.active || endsAt > run.endsAt || startsAt < run.startedAt
    || startsAt <= (run.windows.at(-1)?.start ?? -1)
    || forecast?.model !== "xgboost" || forecast.startsAt !== startsAt) return changed
  const first = forecast.knots?.[0]
  const last = forecast.knots?.at(-1)
  if (first?.time !== startsAt || last?.time !== endsAt || first.price !== openingPrice
    || ![first.price, last.price].every(value => Number.isFinite(value) && value > 0)) return changed
  const direction = last.price > first.price ? "Up" : last.price < first.price ? "Down" : "Flat"
  run.active = { start: startsAt, end: endsAt, open: first.price, predicted: last.price, direction, model: forecast.model }
  return true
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
  let timer
  const deadline = setTimeout(() => finish("complete"), run.endsAt + quoteTimeout - Date.now())

  function finish(status) {
    if (stop.signal.aborted) return
    stop.abort()
    clearTimeout(timer)
    clearTimeout(deadline)
    if (run.active) {
      run.windows.push({ ...run.active, result: "unscored" })
      run.active = null
    }
    run.status = status
    save(run)
    console.log(JSON.stringify(tally(run.windows)))
  }

  async function poll() {
    let delay = 1_500
    try {
      const response = await fetch(api + "/forecast/window", {
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8_000)]),
      })
      if (response.ok) {
        const round = await response.json()
        if (stop.signal.aborted) return
        if (observeRound(run, round)) save(run)
        if (run.active || round?.startsAt < run.startedAt) {
          delay = Math.max(500, round.endsAt - Date.now() + 250)
        }
      }
    } catch {
      // Retry if the local backend restarts.
    }
    if (!stop.signal.aborted) timer = setTimeout(poll, delay)
  }

  process.on("SIGTERM", () => finish("stopped"))
  process.on("SIGINT", () => finish("stopped"))
  await poll()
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
