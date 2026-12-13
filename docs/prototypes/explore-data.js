// Explore uses an illustrative pool snapshot. The header quote is a dated CoinGecko snapshot.
const solQuote = { usd: 60.18, asOf: '8 Dec 2026, 18:02 UTC' };
const pools = [
  { id:'orca-sol', pair:'SOL / USDC', dex:'Orca', vol:4.82, liq:32.4, apr:8.76, address:'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE' },
  { id:'ray-sol', pair:'SOL / USDC', dex:'Raydium', vol:3.61, liq:25.8, apr:7.24, address:'58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2' },
  { id:'met-jup', pair:'JUP / USDC', dex:'Meteora', vol:1.48, liq:11.6, apr:null, address:'HfgjZDmexhFVD28Vkb1NbQwWeXP3uDcVTLPjSGHmRHhL' },
  { id:'orca-jito', pair:'JitoSOL / SOL', dex:'Orca', vol:1.16, liq:18.2, apr:3.12, address:'Hp53XEtt4S8SvPCXarsLSdGfZBuUr5mMmZmX2DRNXQKp' },
  { id:'ray-bonk', pair:'BONK / SOL', dex:'Raydium', vol:.82, liq:6.4, apr:11.2, address:'GtKKKs3yaPdHbQd2aZS4SfWhy8zQ988BJGnKNndLxYsN' },
  { id:'met-pyth', pair:'PYTH / USDC', dex:'Meteora', vol:.57, liq:4.6, apr:null, address:'6UJJapjaWALGfDckjxPk6SgMtv4fuvPsmx3WPxc9VTEx' },
  { id:'orca-usdt', pair:'SOL / USDT', dex:'Orca', vol:2.43, liq:21.3, apr:5.16, address:'FwewVm8u6tFPGewAyHmWAqad9hmF7mvqxK4mJ7iNqqGC' },
  { id:'ray-ray', pair:'RAY / USDC', dex:'Raydium', vol:2.36, liq:14.7, apr:8.35, address:'6UmmUiYoBjSrhakAobJw8BvkmJtDVxaeBtbt7rxWo1mg' },
  { id:'ray-wif', pair:'WIF / SOL', dex:'Raydium', vol:1.92, liq:8.1, apr:13.44, address:'EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx' },
  { id:'pump-usdc', pair:'PUMP / USDC', dex:'PumpSwap', vol:1.31, liq:3.8, apr:15.61, address:'2uF4Xh61rDwxnG9woyxsVQP7zuA6kLFpb3NvnRQeoiSd' },
  { id:'met-jup-sol', pair:'JUP / SOL', dex:'Meteora', vol:1.24, liq:7.2, apr:9.28, address:'HdsFGjjY46twFKjqHqUyT2bnRS4XCo1HaExts5CSNprU' },
  { id:'orca-msol', pair:'mSOL / SOL', dex:'Orca', vol:1.04, liq:12.8, apr:3.86, address:'9EQMEzJdE2LDAY1hw1RytpufdwAXzatYfQ3M2UuT9b88' },
  { id:'stab-usdc', pair:'USDC / USDT', dex:'Stabble', vol:.41, liq:4.3, apr:2.61, url:'https://yields.lince.finance/tracker/solana/stabble/stabble-usdc-usdt' }
];

// Drawer fixtures use the same illustrative snapshot as the Explore table.
// Swap fees are percentages charged per trade.
const poolDetailSnapshot = {
  'orca-sol':     { swapFeePercent: .04, buys: 1924, sells: 1711, wallets: 1462 },
  'ray-sol':      { swapFeePercent: .25, buys: 1422, sells: 1518, wallets: 1138 },
  'met-jup':      { swapFeePercent: null, buys: 961, sells: 840, wallets: 692 },
  'orca-jito':    { swapFeePercent: .01, buys: 271, sells: 306, wallets: 251 },
  'ray-bonk':     { swapFeePercent: .25, buys: 1422, sells: 1195, wallets: 801 },
  'met-pyth':     { swapFeePercent: null, buys: 460, sells: 502, wallets: 383 },
  'orca-usdt':    { swapFeePercent: .04, buys: 1038, sells: 982, wallets: 801 },
  'ray-ray':      { swapFeePercent: .25, buys: 839, sells: 716, wallets: 624 },
  'ray-wif':      { swapFeePercent: .30, buys: 1540, sells: 1306, wallets: 962 },
  'pump-usdc':    { swapFeePercent: .30, buys: 1193, sells: 1044, wallets: 804 },
  'met-jup-sol':  { swapFeePercent: null, buys: 711, sells: 612, wallets: 499 },
  'orca-msol':    { swapFeePercent: .02, buys: 194, sells: 211, wallets: 183 },
  'stab-usdc':    { swapFeePercent: .02, buys: 125, sells: 116, wallets: 94 }
};

function poolDetailValues(pool) {
  const snapshot = poolDetailSnapshot[pool.id];
  return {
    swapFee: snapshot?.swapFeePercent == null ? 'Unavailable' : snapshot.swapFeePercent.toFixed(2) + '%',
    buys: snapshot?.buys?.toLocaleString('en-US') ?? '—',
    sells: snapshot?.sells?.toLocaleString('en-US') ?? '—',
    wallets: snapshot?.wallets?.toLocaleString('en-US') ?? '—'
  };
}

// Explorer destinations are keyed to the specific pool address for each sample row.
function poolUrl(pool) {
  return pool.url ?? 'https://www.geckoterminal.com/solana/pools/' + pool.address;
}

const venuesByVolume = new Map();
for (const pool of pools) {
  venuesByVolume.set(pool.dex, (venuesByVolume.get(pool.dex) ?? 0) + Math.round(pool.vol * 100));
}
const venues = [...venuesByVolume].sort((a, b) => b[1] - a[1]);
const totalVolume = venues.reduce((sum, [, volume]) => sum + volume, 0);
const volumeGroups = [
  ...venues.slice(0,3),
  ['Others', venues.slice(3).reduce((sum, [, volume]) => sum + volume, 0)]
];
const trackedTvl = pools.reduce((sum, p) => sum + Math.round(p.liq * 10), 0) / 10;
// Illustrative four-hour observations ending at the pool snapshot.
const tvlPoints = [
  145.8, 146.1, 147.4, 146.8, 149.6, 151.3,
  153.7, 152.1, 154.6, 151.8, 152.4, 149.8,
  150.4, 152.6, 151.5, 155.7, 158.3, 156.8,
  159.6, 158.1, 159.2, 155.6, 156.4, 154.8,
  157.1, 159.2, 161.8, 160.6, 164.3, 162.8,
  167.3, 165.2, 168.8, 166.6, 170.4, 169.1, trackedTvl
];
const tvlTime = new Intl.DateTimeFormat('en-US', {
  month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23', timeZone:'UTC'
});
const tvlHistory = tvlPoints.map((tvl, i) => ({
  day: tvlTime.format(Date.UTC(2026, 11, 1, 12 + i * 4)) + ' UTC',
  tvl
}));
