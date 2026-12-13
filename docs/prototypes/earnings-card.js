// Tandem artwork shared by the on-screen card and its JPEG export.
const earningsArtwork = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="336" viewBox="0 0 480 336">
  <defs>
    <linearGradient id="plum" x1="0" y1="0" x2="1" y2="1" gradientUnits="objectBoundingBox"><stop stop-color="#40162f"/><stop offset="1" stop-color="#642447"/></linearGradient>
    <linearGradient id="creamLink" x2=".3" y2="1"><stop stop-color="#ffede4"/><stop offset="1" stop-color="#ffc1ca"/></linearGradient>
    <linearGradient id="coralLink" x2=".3" y2="1"><stop stop-color="#ffbd9a"/><stop offset="1" stop-color="#ff866c"/></linearGradient>
    <clipPath id="mainClip"><rect width="480" height="256"/></clipPath>
  </defs>
  <rect width="480" height="336" fill="#ffe4d7"/>
  <g clip-path="url(#mainClip)">
    <rect width="480" height="256" fill="url(#plum)"/>
    <circle data-earnings-ring="outer" cx="414" cy="148" r="132" fill="none" stroke="#703451" stroke-width="1"/>
    <circle data-earnings-ring="inner" cx="414" cy="148" r="112" fill="none" stroke="#703451" stroke-width="1"/>
    <g transform="translate(315 64) rotate(-13 85 85) scale(1.86)">
      <g transform="translate(0 7)"><path fill="#7d4561" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/><path transform="rotate(180 50 50)" fill="#a84443" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/></g>
      <g transform="translate(0 3.5)"><path fill="#ba778b" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/><path transform="rotate(180 50 50)" fill="#d46453" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/></g>
      <g transform="translate(0 0)"><path fill="url(#creamLink)" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/><path transform="rotate(180 50 50)" fill="url(#coralLink)" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/></g>
    </g>
  </g>
  <g transform="translate(25 19) scale(0.311377)"><path id="letter-o" fill="#FFF7F2" fill-rule="evenodd" d="M0 35 Q0 16 19 16 H32 Q51 16 51 35 V47 Q51 66 32 66 H19 Q0 66 0 47 Z M16 36 V46 Q16 52 22 52 H29 Q35 52 35 46 V36 Q35 30 29 30 H22 Q16 30 16 36 Z"/>
  <path id="letter-r" fill="#FFF7F2" fill-rule="evenodd" d="M57 17 H72 V23 C77 18 83 15 91 16 H96 V31 H90 C79 31 73 37 73 48 V64 H57 Z"/>
  <path id="letter-i" fill="#FFF7F2" fill-rule="evenodd" d="M102 16 H118 V64 H102 Z M102 1 H118 V12 H102 Z"/>
  <path id="letter-s" fill="#FFF7F2" fill-rule="evenodd" d="M165 21 L159 32 C154 29 148 27 143 27 C140 27 138 28 138 30 C138 33 142 34 148 36 C160 39 167 43 167 51 C167 60 159 66 146 66 C137 66 129 63 123 59 L129 48 C134 52 140 54 146 54 C149 54 152 53 152 51 C152 49 149 48 141 46 C131 43 124 39 124 31 C124 21 133 15 145 15 C153 15 160 17 165 21 Z"/></g>
  <rect data-period-badge="" x="348" y="17" width="109" height="31" rx="15.5" fill="#62334c" stroke="#89536b"/>
  <path d="M0 256h480" fill="none" stroke="#f0bcad" stroke-width="1"/>
</svg>`;

const cardMoney = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const depositMoney = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 2
});
const cardWindows = {1:'Past 24 hours', 7:'Past 7 days', 30:'Past 30 days'};
const cardDate = new Intl.DateTimeFormat('en-GB', {
  day:'numeric', month:'short', year:'numeric', timeZone:'UTC'
});
const cardTime = new Intl.DateTimeFormat('en-GB', {
  hour:'2-digit', minute:'2-digit', hourCycle:'h23', timeZone:'UTC'
});

function earningsCard(pool, deposit, days) {
  const fee = historicalFees(fomoPools[pool.id], deposit, days, fomoAsOf);
  const amount = fee === null ? 'History unavailable' : fee > 0 && fee < 0.005 ? '<+$0.01' : '+' + cardMoney.format(fee);
  const depositText = Number.isInteger(deposit) ? depositMoney.format(deposit) : cardMoney.format(deposit);
  const stamp = cardDate.format(fomoAsOf) + ' · ' + cardTime.format(fomoAsOf) + ' UTC';
  const measure = document.createElement('canvas').getContext('2d');
  function label(value, x, y, size, weight, color, maxWidth, align = 'left', screenOffset = 0) {
    measure.font = weight + ' ' + size + 'px Sora';
    size *= Math.min(1, maxWidth / Math.max(1,measure.measureText(value).width));
    return {value, x, y, size, weight, color, align, screenOffset};
  }
  const compactDeposit = depositText.length > 22 ? '$' + deposit.toExponential(3) : depositText;
  return {
    fee, amount, depositText,
    description: pool.pair + ' on ' + pool.dex + '. ' + (fee === null ? 'Fee history unavailable' : amount + ' estimated trading fees') +
      ' on a hypothetical ' + depositText + ' deposit. ' + cardWindows[days] + '. As of ' + stamp + '.',
    labels: [
      label(cardWindows[days],402,37,14,600,'#fff2ed',90,'center',-36.5),
      label('Estimated trading fees',25,111,17,500,'#ffcec7',260),
      label(amount,22,183,fee===null ? 32 : 77,700,'#fff7f2',282),
      label('on a ' + compactDeposit + ' deposit',26,218,19,500,'#fff1e9',282),
      label(pool.pair,25,284,23,700,'#512038',225),
      label(pool.dex,25,304,16,500,'#734054',210),
      label(stamp,25,323,13,500,'#734054',211)
    ]
  };
}

function showCardArtwork(host, card) {
  const ns = 'http://www.w3.org/2000/svg';
  if (!host.firstElementChild) {
    host.innerHTML = earningsArtwork;
    const svg = host.firstElementChild;
    svg.setAttribute('role','img');
    const badge = svg.querySelector('[data-period-badge]');
    badge.setAttribute('x','315');
    badge.setAttribute('width','101');
    const labels = document.createElementNS(ns,'g');
    labels.setAttribute('data-earnings-labels','');
    svg.append(labels);
  }
  const svg = host.firstElementChild;
  svg.setAttribute('aria-label',card.description);
  const labels = document.createDocumentFragment();
  for (const line of card.labels) {
    const text = document.createElementNS(ns,'text');
    for (const [key,value] of Object.entries({
      x:line.x + line.screenOffset, y:line.y, 'font-family':'Sora, sans-serif', 'font-weight':line.weight,
      'font-size':line.size, fill:line.color, 'text-anchor':{left:'start',right:'end',center:'middle'}[line.align]
    })) text.setAttribute(key,value);
    text.textContent = line.value;
    labels.append(text);
  }
  svg.querySelector('[data-earnings-labels]').replaceChildren(labels);
  return svg;
}

let earningsIntro;
function finishEarningsIntro() {
  earningsIntro?.complete();
  earningsIntro = null;
}

function playEarningsIntro(svg) {
  finishEarningsIntro();
  const anime = window.anime;
  if (reduced.matches || !anime?.svg?.createDrawable) return;
  const rings = svg.querySelectorAll('[data-earnings-ring]');
  const lines = anime.svg.createDrawable(rings, 0.5, 0.5);
  earningsIntro = anime.animate(lines, {
    draw: ['0.5 0.5', '0 1'],
    stroke: ['#e5a7aa', '#703451'],
    delay: anime.stagger(140),
    duration: 1050,
    ease: 'inOutSine'
  });
}

let earningsBackground;
async function earningsJpeg(card) {
  if (!earningsBackground) {
    const image = new Image();
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(earningsArtwork);
    earningsBackground = image.decode().then(() => image).catch(error => { earningsBackground = null; throw error; });
  }
  const background = await earningsBackground;
  const canvas = document.createElement('canvas');
  canvas.width = 1440;
  canvas.height = 1008;
  const ctx = canvas.getContext('2d');
  ctx.scale(3,3);
  // JPEG is opaque, so the card's curves sit on the Oris cream canvas.
  ctx.fillStyle = '#fff7f2';
  ctx.fillRect(0, 0, 480, 336);
  ctx.beginPath();
  ctx.roundRect(0, 0, 480, 336, 25);
  ctx.clip();
  ctx.drawImage(background,0,0,480,336);
  for (const line of card.labels) {
    ctx.font = line.weight + ' ' + line.size + 'px Sora';
    ctx.textAlign = line.align;
    ctx.fillStyle = line.color;
    ctx.fillText(line.value,line.x,line.y);
  }
  return new Promise((resolve,reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error('JPEG encoding failed'));
  }, 'image/jpeg', 0.94));
}
