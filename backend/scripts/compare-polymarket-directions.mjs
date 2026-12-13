// Join the frozen, out-of-sample calls to resolved winners only. No BTC prices.
import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../data/forecast-backtest/", import.meta.url))
const output = resolve(root, "direction")
const report = JSON.parse(await readFile(resolve(output, "report.json"), "utf8"))
const archive = resolve(root, report.testEndExclusive)
const read = async name => JSON.parse(await readFile(resolve(archive, name + ".json"), "utf8"))
const { start, end } = await read("range")
const winners = new Map()
for (const { time, up } of await read("polymarket-directions")) {
  if (time % 300 !== 0 || time < start || time >= end || winners.has(time) || ![0, 1].includes(up)) {
    throw new Error("Invalid or duplicate Polymarket result")
  }
  winners.set(time, up ? 1 : -1)
}

const [header, ...lines] = (await readFile(resolve(output, "calls.csv"), "utf8")).trim().split(/\r?\n/)
if (header !== "opening_utc_seconds,actual,xgboost,current_proxy,training_majority"
    || lines.length !== report.primary.scored) throw new Error("Unexpected call archive")
const joined = []
const seen = new Set()
for (const line of lines) {
  const [time, coinbase, call, prior] = line.split(",").map(Number)
  if (time % 300 !== 0 || time < start || time >= end || seen.has(time)
      || ![coinbase, call, prior].every(value => Math.abs(value) === 1)) throw new Error("Invalid or duplicate call")
  seen.add(time)
  if (winners.has(time)) joined.push({ time, coinbase, call, prior, winner: winners.get(time) })
}
const count = predicate => joined.filter(predicate).length
const score = predicate => {
  const wins = count(predicate)
  return { wins, losses: joined.length - wins, winRate: wins / joined.length }
}
if (!joined.length) throw new Error("No matching Polymarket rounds")
const summary = {
  testStart: report.trainEndExclusive, testEndExclusive: report.testEndExclusive,
  calls: lines.length, matched: joined.length, unmatched: lines.length - joined.length,
  xgboostPolymarket: score(r => r.call === r.winner),
  xgboostCoinbase: score(r => r.call === r.coinbase),
  previousModelPolymarket: score(r => r.prior === r.winner),
  sameSide: count(r => r.winner === r.coinbase),
  bothWins: count(r => r.call === r.winner && r.call === r.coinbase),
  bothLosses: count(r => r.call !== r.winner && r.call !== r.coinbase),
  coinbaseOnlyWins: count(r => r.call !== r.winner && r.call === r.coinbase),
  polymarketOnlyWins: count(r => r.call === r.winner && r.call !== r.coinbase),
}
const side = value => value === 1 ? "Up" : "Down"
const csv = ["opening_utc,xgboost,polymarket,coinbase,polymarket_result,market",
  ...joined.map(({ time, call, winner, coinbase }) => [
    new Date(time * 1000).toISOString(), side(call), side(winner), side(coinbase),
    call === winner ? "Win" : "Loss", `https://polymarket.com/event/btc-updown-5m-${time}`,
  ].join(","))]
await writeFile(resolve(output, "polymarket.csv"), csv.join("\n") + "\n")
await writeFile(resolve(output, "polymarket.json"), JSON.stringify(summary, null, 2) + "\n")
console.log(summary)
