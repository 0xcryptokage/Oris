// Fictional, consecutive 24-hour intervals ending at the Explore sample timestamp.
// Each row records USD volume, opening TVL, and opening circulating LP supply, in millions.
const fomoAsOf = Date.parse('2026-12-07T12:00:00Z');
const fomoDay = 86_400_000;

function samplePool(rows) {
  return {
    swapFee: 0.0025,
    lpFraction: 0.84,
    days: rows.map(([volume, tvl, supply], index) => ({
      start: fomoAsOf - (rows.length - index) * fomoDay,
      volume: volume * 1_000_000,
      tvl: tvl * 1_000_000,
      supply: supply * 1_000_000
    }))
  };
}

// Simulated daily fees in cents for a $1,000 reference position. Each lookback
// assumes unchanged principal and the same liquidity strategy as that position.
function samplePosition(dailyFeeCents) {
  return {
    referenceDeposit: 1000,
    days: dailyFeeCents.map((feeCents, index) => ({
      start: fomoAsOf - (dailyFeeCents.length - index) * fomoDay,
      feeCents
    }))
  };
}

const fomoPools = {
  'orca-usdt': samplePosition([
    12,16,13,18,12,14,9,13,15,12,16,16,14,12,17,18,12,15,17,14,17,15,12,16,15,13,16,17,12,15
  ]),
  'ray-ray': samplePosition([
    18,21,26,19,16,23,26,18,22,25,24,20,24,18,23,24,28,23,25,19,21,25,22,27,22,24,18,24,26,21
  ]),
  'ray-wif': samplePosition([
    25,36,44,37,29,38,35,44,41,35,39,27,41,33,36,43,38,37,44,30,40,46,37,42,36,35,33,42,47,35
  ]),
  'pump-usdc': samplePosition([
    37,49,42,45,30,41,56,44,32,55,46,44,33,38,50,48,44,47,35,44,46,52,43,48,40,51,54,46,37,49
  ]),
  'met-jup-sol': samplePosition([
    20,22,25,31,25,28,24,27,25,26,20,29,23,31,20,27,25,29,24,26,29,23,25,27,28,22,27,31,26,24
  ]),
  'orca-msol': samplePosition([
    8,12,11,11,8,9,13,11,10,12,8,10,12,9,12,11,9,11,10,12,9,12,11,10,12,11,10,13,9,11
  ]),
  'stab-usdc': samplePosition([
    6,7,8,5,7,6,9,5,6,9,6,7,7,8,6,8,6,7,6,8,7,6,8,7,7,6,8,9,6,7
  ]),
  'orca-sol': samplePosition([
    20, 18, 26, 29, 21, 28, 17, 24, 20, 33, 25, 18, 19, 27, 20,
    30, 28, 22, 35, 20, 24, 29, 19, 26, 34, 20, 28, 32, 25, 29
  ]),
  'met-jup': samplePosition([
    48, 62, 41, 73, 58, 51, 86, 66, 49, 71, 53, 76, 59, 65, 44,
    80, 56, 69, 90, 52, 74, 83, 61, 55, 82, 66, 59, 94, 73, 68
  ]),
  'orca-jito': samplePosition([
    7, 9, 8, 10, 6, 8, 7, 11, 9, 7, 10, 8, 9, 6, 8,
    10, 7, 9, 8, 11, 7, 8, 10, 8, 9, 7, 12, 8, 9, 10
  ]),
  'met-pyth': samplePosition([
    38, 45, 32, 63, 42, 31, 57, 49, 35, 64, 38, 47, 51, 42, 37,
    58, 52, 43, 61, 48, 36, 55, 39, 50, 46, 58, 41, 67, 52, 43
  ]),
  'ray-sol': samplePool([
    [2.21, 22.0, 8.42], [3.08, 22.6, 8.48], [2.65, 22.1, 8.44],
    [4.03, 23.0, 8.56], [3.36, 23.5, 8.60], [2.19, 22.9, 8.57],
    [1.94, 22.8, 8.54], [2.76, 23.3, 8.61], [3.41, 23.7, 8.65],
    [2.90, 23.4, 8.62], [3.62, 24.0, 8.70], [4.17, 24.3, 8.74],
    [3.28, 24.1, 8.73], [2.44, 23.8, 8.68], [2.87, 24.1, 8.72],
    [3.11, 24.4, 8.77], [4.02, 24.7, 8.82], [3.83, 24.8, 8.85],
    [2.58, 24.2, 8.77], [2.97, 24.5, 8.81], [3.43, 24.8, 8.88],
    [3.76, 25.0, 8.92], [4.09, 25.4, 8.98], [3.80, 25.1, 8.95],
    [4.31, 25.6, 9.01], [3.23, 25.3, 8.96], [2.95, 25.0, 8.92],
    [4.52, 25.5, 9.02], [3.98, 25.9, 9.07], [3.61, 25.8, 9.05]
  ]),
  'ray-bonk': samplePool([
    [0.56, 5.53, 2.94], [0.68, 5.58, 2.97], [0.61, 5.62, 2.98],
    [0.74, 5.70, 2.99], [0.53, 5.62, 2.97], [0.82, 5.73, 3.00],
    [0.67, 5.78, 3.01], [0.58, 5.72, 2.99], [0.79, 5.84, 3.03],
    [0.69, 5.79, 3.02], [0.75, 5.87, 3.04], [0.84, 5.93, 3.06],
    [0.61, 5.88, 3.04], [0.66, 5.91, 3.05], [0.72, 5.99, 3.08],
    [0.94, 6.04, 3.10], [0.70, 5.97, 3.07], [0.63, 5.90, 3.06],
    [0.76, 5.96, 3.08], [0.83, 6.06, 3.11], [0.65, 6.02, 3.10],
    [0.92, 6.11, 3.12], [0.73, 6.08, 3.11],
    [0.71, 6.02, 3.11], [0.59, 6.13, 3.13], [0.62, 6.08, 3.12],
    [0.88, 6.31, 3.17], [1.05, 6.55, 3.22], [0.78, 6.42, 3.19],
    [0.82, 6.4, 3.18]
  ])
};

function historicalFees(history, deposit, days, end) {
  if (!history || !Number.isFinite(deposit) || deposit <= 0 || !Number.isInteger(days) || days < 1) return null;
  const start = end - days * fomoDay;
  const window = history.days.filter(row => row.start >= start && row.start < end);
  if (window.length !== days || window.some((row, i) => row.start !== start + i * fomoDay)) return null;
  if (history.referenceDeposit !== undefined) {
    if (!Number.isFinite(history.referenceDeposit) || history.referenceDeposit <= 0 ||
        window.some(row => !Number.isSafeInteger(row.feeCents) || row.feeCents < 0)) return null;
    const cents = window.reduce((sum, row) => sum + row.feeCents, 0);
    return deposit * (cents / (100 * history.referenceDeposit));
  }
  // Full-range fixtures use the hypothetical LP units minted at entry, then
  // update their share of trading fees as the pool's circulating supply changes.
  const { swapFee, lpFraction } = history;
  if (![swapFee, lpFraction].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return null;
  if (window.some(row =>
    !Number.isFinite(row.volume) || row.volume < 0 ||
    !Number.isFinite(row.supply) || row.supply <= 0
  )) return null;
  const entry = window[0];
  if (!Number.isFinite(entry.tvl) || entry.tvl <= 0) return null;
  // Divide through by the hypothetical units to keep very large deposits finite.
  return window.reduce((fees, row) => {
    const share = 1 / (1 + (row.supply / entry.supply) * (entry.tvl / deposit));
    return fees + row.volume * swapFee * lpFraction * share;
  }, 0);
}

let earningsRender = 0;

function showFomo(poolId) {
  const pool = byId(poolId);
  if (!pool) return;
  const dialog = $('earnings'), form = $('earnings-form'), custom = $('earnings-custom');
  const share = $('earnings-share'), input = $('earnings-deposit'), status = $('earnings-status');
  const shareOptions = $('earnings-share-options'), shareOnX = $('earnings-x');
  let deposit = 1000, days = 7, file = null;

  function showShareOptions(open) {
    shareOptions.hidden = !open;
    share.setAttribute('aria-expanded', String(open));
  }

  async function render(entering = false) {
    const revision = ++earningsRender;
    showShareOptions(false);
    share.disabled = true;
    file = null;
    status.classList.remove('sr');
    status.textContent = '';
    const makeCard = () => earningsCard(pool, deposit, days);
    const svg = showCardArtwork($('earnings-art'), makeCard());
    if (entering) playEarningsIntro(svg);
    try {
      await document.fonts.ready;
      if (revision !== earningsRender || !dialog.open) return;
      const card = makeCard();
      showCardArtwork($('earnings-art'), card);
      if (card.fee === null) return;
      const jpeg = await earningsJpeg(card);
      if (revision !== earningsRender || !dialog.open) return;
      file = new File([jpeg], 'oris-' + pool.id + '-' + days + 'd.jpg', {type:'image/jpeg'});
      const intent = new URL('https://x.com/intent/tweet');
      intent.searchParams.set('text',
        'Estimated fees on Oris: ' + card.amount + ' for a hypothetical ' + card.depositText +
        ' deposit in ' + pool.pair + ' on ' + pool.dex + '. ' + cardWindows[days] + '.');
      shareOnX.href = intent.href;
      share.disabled = false;
    } catch {
      if (revision === earningsRender) status.textContent = 'Couldn’t prepare the card image.';
    }
  }

  function editing(open) {
    showShareOptions(false);
    form.hidden = !open;
    $('earnings-view').hidden = open;
    dialog.setAttribute('aria-label', open ? 'Customize earnings' : 'Pool earnings');
    status.textContent = '';
    if (open) {
      finishEarningsIntro();
      input.value = String(deposit);
      form.querySelector('input[value="' + days + '"]').checked = true;
      input.focus();
      input.select();
    } else custom.focus({preventScroll:true});
  }

  custom.onclick = () => editing(true);
  $('earnings-cancel').onclick = () => editing(false);
  form.querySelector('.earnings-presets').onclick = event => {
    const choice = event.target.closest('[data-amount]');
    if (choice) { input.value = choice.dataset.amount; input.focus(); input.select(); }
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (!form.reportValidity() || !Number.isFinite(input.valueAsNumber)) return;
    deposit = input.valueAsNumber;
    days = Number(form.elements.period.value);
    editing(false);
    render();
  };
  dialog.oncancel = event => {
    if (!shareOptions.hidden) {
      event.preventDefault();
      showShareOptions(false);
      share.focus();
    } else if (!form.hidden) {
      event.preventDefault();
      editing(false);
    }
  };
  dialog.onclick = event => {
    if (event.target === dialog) {
      dialog.close();
      return;
    }
    if (!shareOptions.hidden && !shareOptions.contains(event.target) && !share.contains(event.target)) {
      const hadFocus = shareOptions.contains(document.activeElement);
      showShareOptions(false);
      if (hadFocus) share.focus({preventScroll:true});
    }
  };
  share.onclick = () => {
    if (!file) return;
    showShareOptions(shareOptions.hidden);
    if (!shareOptions.hidden) shareOnX.focus();
  };

  function downloadCard() {
    if (!file) return;
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    dialog.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showShareOptions(false);
    share.focus({preventScroll:true});
    status.classList.add('sr');
    status.textContent = 'JPG download started.';
  }

  $('earnings-download').onclick = downloadCard;
  shareOnX.onclick = downloadCard;
  // Restore the result state before opening so native dialog focus returns to the row icon on close.
  form.hidden = true;
  $('earnings-view').hidden = false;
  dialog.setAttribute('aria-label', 'Pool earnings');
  dialog.showModal();
  render(true);
}
