/* =========================================================================
HARDGATE — regime.js
Market-wide RISK-ON / RISK-OFF regime dashboard (tab id 'regime').

Seven gauges, rendered as a ledger with BULL/BEAR/N-A stamps:
  R1 BTC 1d trend       close vs EMA200 (+ EMA50/200 golden|death cross)  ±1
  R2 ETH/BTC 1d ratio   EMA20 slope over 5 bars (alt-strength proxy)      ±1
  R3 BTC dominance      <50% alt-favorable · >55% risk-off · else 0       ±1/0
  R4 Fear & Greed       >60 greed +1 · <25 fear -1 · 25-60 neutral        ±1/0
  R5 DXY                20d trend FALLING +1 · RISING -1                  ±1/0
  R6 US 10Y yield       20d trend FALLING +1 · RISING -1                  ±1/0
  R7 GOLD (PAXG)        close vs EMA200 — HEDGE DEMAND, informational only

Score >= +3 RISK-ON · <= -3 RISK-OFF · else MIXED — SELECTIVE.
N/A gauges score 0 — an honest dashboard shows holes.

Classic script, no build step. Loads after indicators.js / indicators2.js /
binance.js / macro.js. Exposes ONLY window.regimeVerdict (pure, testable)
plus the window.HG_tabs registration. Never throws at load time; every
external global is feature-checked before use; every fetch has a 10-15s
AbortController timeout and resolves null on failure.
========================================================================= */
(function(){
'use strict';

var W = (typeof window !== 'undefined') ? window :
        (typeof globalThis !== 'undefined') ? globalThis : this;

/* ---------------- local dependency-free helpers ---------------- */

function rgEsc(s){
  return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function(c){
    return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
  });
}

/* Adaptive number format, self-contained (index.html's px/fmt/pct are NOT
   required here — the pure verdict function must stay test-deterministic). */
function rgNum(n, dp){
  n = +n;
  if (!isFinite(n)) return 'n/a';
  var a = Math.abs(n);
  var d = (dp !== undefined) ? dp : (a >= 1000 ? 1 : (a >= 100 ? 2 : (a >= 1 ? 3 : 5)));
  return n.toLocaleString('en-US', { maximumFractionDigits: d });
}

/* Strict numeric coercion: null/undefined/'' become NaN (unlike +null -> 0). */
function rgToNum(x){
  if (x === null || x === undefined || x === '') return NaN;
  return +x;
}

function rgSleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }

/* ---------------- fetch plumbing (binance.js pattern) ---------------- */

var RG_CACHE_MS = 60*1000;
var __rgCache = new Map();
function rgCacheGet(key){
  var h = __rgCache.get(key);
  return (h && (Date.now() - h.at) < RG_CACHE_MS) ? h.val : undefined;
}
function rgCachePut(key, val){
  if (val !== null && val !== undefined) __rgCache.set(key, { at: Date.now(), val: val });
  return val;
}

var __rgBucket = (typeof makeTokenBucket === 'function') ? makeTokenBucket(2, 2) : null;

async function rgFetchJson(url, timeoutMs){
  try{
    var ctrl = new AbortController();
    var timer = setTimeout(function(){ ctrl.abort(); }, timeoutMs || 12000);
    try{
      if (__rgBucket){
        var w = __rgBucket.take();
        if (w > 0) await rgSleep(Math.min(w, 2000));
      }
      var res = await fetch(url, { signal: ctrl.signal });
      if (!res || !res.ok) return null;
      return await res.json();
    } finally { clearTimeout(timer); }
  }catch(e){ return null; }
}

/* ---------------- per-gauge async fetchers (null on any failure) -------- */

async function rgFetchBtc(){
  try{
    if (typeof binanceKlines !== 'function' || typeof ema !== 'function') return null;
    var key = 'rg|btc', hit = rgCacheGet(key); if (hit !== undefined) return hit;
    var rows = await binanceKlines('BTCUSDT', '1d', 260);
    if (!rows || rows.length < 205) return null;
    var closes = rows.map(function(r){ return r.c; });
    var e200 = ema(closes, 200), e50 = ema(closes, 50), n = closes.length;
    var out = { close: +closes[n-1], ema50: +e50[n-1], ema200: +e200[n-1] };
    if (!isFinite(out.close) || !isFinite(out.ema50) || !isFinite(out.ema200)) return null;
    return rgCachePut(key, out);
  }catch(e){ return null; }
}

async function rgFetchEthBtc(){
  try{
    if (typeof ema !== 'function' || typeof fetch !== 'function') return null;
    var key = 'rg|ethbtc', hit = rgCacheGet(key); if (hit !== undefined) return hit;
    var raw = await rgFetchJson('https://api.binance.com/api/v3/klines?symbol=ETHBTC&interval=1d&limit=120');
    if (!Array.isArray(raw)) return null;
    var closes = [];
    for (var i = 0; i < raw.length; i++){
      if (!raw[i]) continue;
      var c = +raw[i][4];
      if (isFinite(c)) closes.push(c);
    }
    if (closes.length < 26) return null;
    var e20 = ema(closes, 20), n = closes.length;
    var out = { ema20Now: +e20[n-1], ema20Prev: +e20[n-6], last: +closes[n-1] };
    if (!isFinite(out.ema20Now) || !isFinite(out.ema20Prev)) return null;
    return rgCachePut(key, out);
  }catch(e){ return null; }
}

async function rgFetchBtcDominance(){
  try{
    if (typeof fetch !== 'function') return null;
    var key = 'rg|btcd', hit = rgCacheGet(key); if (hit !== undefined) return hit;
    var j = await rgFetchJson('https://api.coingecko.com/api/v3/global');
    var p = j && j.data && j.data.market_cap_percentage ? +j.data.market_cap_percentage.btc : NaN;
    if (!isFinite(p)) return null;
    return rgCachePut(key, { pct: p });
  }catch(e){ return null; }
}

async function rgFetchFng(){
  try{
    if (typeof fetch !== 'function') return null;
    var key = 'rg|fng', hit = rgCacheGet(key); if (hit !== undefined) return hit;
    var j = await rgFetchJson('https://api.alternative.me/fng/?limit=2');
    var arr = j && j.data;
    if (!Array.isArray(arr) || !arr.length || !arr[0]) return null;
    var v = +arr[0].value;
    if (!isFinite(v)) return null;
    var prev = (arr.length > 1 && arr[1]) ? +arr[1].value : NaN;
    return rgCachePut(key, {
      value: v,
      classification: String(arr[0].value_classification || ''),
      change: isFinite(prev) ? v - prev : null
    });
  }catch(e){ return null; }
}

async function rgFetchDxy(){
  try{
    if (typeof getDXY !== 'function') return null;
    var key = 'rg|dxy', hit = rgCacheGet(key); if (hit !== undefined) return hit;
    var d = await getDXY();
    if (!d || !isFinite(+d.value)) return null;
    return rgCachePut(key, {
      value: +d.value,
      trend20: d.trend20 || null,
      change20Pct: isFinite(+d.change20Pct) ? +d.change20Pct : null
    });
  }catch(e){ return null; }
}

async function rgFetchUs10y(){
  try{
    if (typeof getGoldMacro !== 'function') return null;
    var key = 'rg|tnx', hit = rgCacheGet(key); if (hit !== undefined) return hit;
    var m = await getGoldMacro();
    if (!m) return null;
    var tnx = isFinite(+m.tnx) ? +m.tnx : null;
    var trend = m.tnxTrend || null;
    if (tnx === null && !trend) return null;
    return rgCachePut(key, { value: tnx, trend: trend });
  }catch(e){ return null; }
}

async function rgFetchGold(){
  try{
    if (typeof binanceKlines !== 'function' || typeof ema !== 'function') return null;
    var key = 'rg|gold', hit = rgCacheGet(key); if (hit !== undefined) return hit;
    var rows = await binanceKlines('PAXGUSDT', '1d', 260);
    if (!rows || rows.length < 205) return null;
    var closes = rows.map(function(r){ return r.c; });
    var e200 = ema(closes, 200), n = closes.length;
    var out = { close: +closes[n-1], ema200: +e200[n-1] };
    if (!isFinite(out.close) || !isFinite(out.ema200)) return null;
    return rgCachePut(key, out);
  }catch(e){ return null; }
}

/* ---------------- PURE verdict / classifier ----------------
   components: { btc:{close,ema50,ema200}, ethbtc:{ema20Now,ema20Prev,last},
     btcd:{pct}, fng:{value,classification,change}, dxy:{value,trend20,change20Pct},
     us10y:{value,trend}, gold:{close,ema200} }  — every entry nullable.
   Returns { score, word, why, cls, rows, scoredTotal }. Never throws.     */
function regimeVerdict(components){
  components = components || {};
  var rows = [];

  function push(id, name, short, detail, stamp, score, scored){
    rows.push({
      id: id, name: name, short: short, detail: detail,
      stamp: stamp,
      stampClass: stamp === 'BULL' ? 'pass' : (stamp === 'BEAR' ? 'veto' : 'na'),
      score: score, scored: !!scored
    });
  }

  /* R1 — BTC trend vs 200EMA, with EMA50/200 cross context */
  (function(){
    var b = components.btc;
    if (!b){ push('R1','BTC TREND (1D)','BTC trend','data unavailable','NA',0,true); return; }
    var close = rgToNum(b.close), e200 = rgToNum(b.ema200), e50 = rgToNum(b.ema50);
    if (!isFinite(close) || !isFinite(e200) || !isFinite(e50)){
      push('R1','BTC TREND (1D)','BTC trend','data unavailable','NA',0,true); return;
    }
    var cross = e50 > e200 ? 'GOLDEN CROSS' : (e50 < e200 ? 'DEATH CROSS' : 'EMA50 AT 200EMA');
    var pxTxt = 'close ' + rgNum(close) + ' · ema200 ' + rgNum(e200);
    if (close > e200)      push('R1','BTC TREND (1D)','BTC trend up',  'BTC ABOVE 200EMA · ' + cross + ' · ' + pxTxt, 'BULL',  1, true);
    else if (close < e200) push('R1','BTC TREND (1D)','BTC trend down','BTC BELOW 200EMA · ' + cross + ' · ' + pxTxt, 'BEAR', -1, true);
    else                   push('R1','BTC TREND (1D)','BTC trend',     'BTC AT 200EMA · '    + cross + ' · ' + pxTxt, 'NA',    0, true);
  })();

  /* R2 — ETH/BTC EMA20 slope (5 bars), alt-strength proxy */
  (function(){
    var e = components.ethbtc;
    if (!e){ push('R2','ETH/BTC RATIO (1D)','ETH/BTC','data unavailable','NA',0,true); return; }
    var now = rgToNum(e.ema20Now), prev = rgToNum(e.ema20Prev);
    if (!isFinite(now) || !isFinite(prev)){
      push('R2','ETH/BTC RATIO (1D)','ETH/BTC','data unavailable','NA',0,true); return;
    }
    var pxTxt = 'ema20 ' + rgNum(now, 5) + ' vs ' + rgNum(prev, 5) + ' (5 bars)';
    if (now > prev)      push('R2','ETH/BTC RATIO (1D)','ETH/BTC rising', 'EMA20 RISING (5 BARS) · alts gaining on BTC · ' + pxTxt, 'BULL',  1, true);
    else if (now < prev) push('R2','ETH/BTC RATIO (1D)','ETH/BTC falling','EMA20 FALLING (5 BARS) · alts losing to BTC · ' + pxTxt, 'BEAR', -1, true);
    else                 push('R2','ETH/BTC RATIO (1D)','ETH/BTC',        'EMA20 FLAT (5 BARS) · no alt edge · ' + pxTxt, 'NA', 0, true);
  })();

  /* R3 — BTC dominance: <50% alt-favorable, >55% risk-off, between = 0 */
  (function(){
    var d = components.btcd;
    if (!d){ push('R3','BTC DOMINANCE','BTC.D','data unavailable','NA',0,true); return; }
    var p = rgToNum(d.pct);
    if (!isFinite(p)){ push('R3','BTC DOMINANCE','BTC.D','data unavailable','NA',0,true); return; }
    var txt = 'BTC.D ' + rgNum(p, 1) + '%';
    if (p < 50)      push('R3','BTC DOMINANCE','BTC.D alt-favorable', txt + ' · BELOW 50% — capital rotating toward alts', 'BULL',  1, true);
    else if (p > 55) push('R3','BTC DOMINANCE','BTC.D risk-off',      txt + ' · ABOVE 55% — risk-off for alts',          'BEAR', -1, true);
    else             push('R3','BTC DOMINANCE','BTC.D',               txt + ' · 50–55 mid-zone — no alt edge',           'NA',    0, true);
  })();

  /* R4 — Fear & Greed: >60 greed +1, <25 fear -1, 25-60 neutral */
  (function(){
    var f = components.fng;
    if (!f){ push('R4','FEAR & GREED','F&G','data unavailable','NA',0,true); return; }
    var v = rgToNum(f.value);
    if (!isFinite(v)){ push('R4','FEAR & GREED','F&G','data unavailable','NA',0,true); return; }
    var cls = f.classification ? String(f.classification).toUpperCase()
                               : (v > 60 ? 'GREED' : (v < 25 ? 'FEAR' : 'NEUTRAL'));
    var chg = rgToNum(f.change);
    var txt = cls + ' ' + rgNum(v, 0) + (isFinite(chg) ? ' (' + (chg >= 0 ? '+' : '') + rgNum(chg, 0) + ' d/d)' : '');
    if (v > 60)      push('R4','FEAR & GREED','greed ' + rgNum(v, 0), txt + ' · risk appetite high',    'BULL',  1, true);
    else if (v < 25) push('R4','FEAR & GREED','fear '  + rgNum(v, 0), txt + ' · risk appetite frozen',  'BEAR', -1, true);
    else             push('R4','FEAR & GREED','F&G',                  txt + ' · 25–60 neutral zone',    'NA',    0, true);
  })();

  /* R5 — DXY 20-day trend: FALLING +1 (tailwind), RISING -1 (headwind) */
  (function(){
    var x = components.dxy;
    if (!x){ push('R5','DXY (DOLLAR)','DXY','data unavailable','NA',0,true); return; }
    var val = rgToNum(x.value);
    var tr = x.trend20 ? String(x.trend20).toUpperCase() : '';
    var chg = rgToNum(x.change20Pct);
    var txt = 'DXY ' + (isFinite(val) ? rgNum(val, 2) : 'n/a') +
              (isFinite(chg) ? ' (' + (chg >= 0 ? '+' : '') + rgNum(chg, 1) + '% 20d)' : '');
    if (tr === 'FALLING')      push('R5','DXY (DOLLAR)','DXY falling', txt + ' · FALLING — dollar tailwind for risk', 'BULL',  1, true);
    else if (tr === 'RISING')  push('R5','DXY (DOLLAR)','DXY rising',  txt + ' · RISING — dollar headwind for risk',  'BEAR', -1, true);
    else                       push('R5','DXY (DOLLAR)','DXY',         txt + ' · ' + (tr || 'FLAT') + ' — no dollar edge', 'NA', 0, true);
  })();

  /* R6 — US 10Y yield 20-day trend: FALLING +1, RISING -1 */
  (function(){
    var y = components.us10y;
    if (!y){ push('R6','US 10Y YIELD','yields','data unavailable','NA',0,true); return; }
    var val = rgToNum(y.value);
    var tr = y.trend ? String(y.trend).toUpperCase() : '';
    var txt = '10Y ' + (isFinite(val) ? rgNum(val, 2) + '%' : 'n/a');
    if (tr === 'FALLING')      push('R6','US 10Y YIELD','yields falling', txt + ' · FALLING — yield tailwind for risk', 'BULL',  1, true);
    else if (tr === 'RISING')  push('R6','US 10Y YIELD','yields rising',  txt + ' · RISING — yield headwind for risk',  'BEAR', -1, true);
    else                       push('R6','US 10Y YIELD','yields',         txt + ' · ' + (tr || 'FLAT') + ' — no yield edge', 'NA', 0, true);
  })();

  /* R7 — GOLD vs 200EMA: HEDGE DEMAND, informational only, never scored */
  (function(){
    var g = components.gold;
    if (!g){ push('R7','HEDGE DEMAND (GOLD)','gold','data unavailable · informational — not scored','NA',0,false); return; }
    var close = rgToNum(g.close), e200 = rgToNum(g.ema200);
    if (!isFinite(close) || !isFinite(e200)){
      push('R7','HEDGE DEMAND (GOLD)','gold','data unavailable · informational — not scored','NA',0,false); return;
    }
    var pxTxt = 'PAXG close ' + rgNum(close) + ' · ema200 ' + rgNum(e200) + ' · informational — not scored';
    if (close > e200)      push('R7','HEDGE DEMAND (GOLD)','gold','PAXG ABOVE 200EMA · hedge bid firm · ' + pxTxt, 'BULL', 0, false);
    else if (close < e200) push('R7','HEDGE DEMAND (GOLD)','gold','PAXG BELOW 200EMA · hedge bid soft · ' + pxTxt, 'BEAR', 0, false);
    else                   push('R7','HEDGE DEMAND (GOLD)','gold','PAXG AT 200EMA · ' + pxTxt, 'NA', 0, false);
  })();

  /* ---------------- aggregate ---------------- */
  var score = 0, scoredTotal = 0, zeroCount = 0, drivers = [];
  for (var i = 0; i < rows.length; i++){
    var r = rows[i];
    if (!r.scored) continue;
    scoredTotal++;
    score += r.score;
    if (r.score !== 0) drivers.push((r.score > 0 ? '+1 ' : '-1 ') + r.short);
    else zeroCount++;
  }
  var word, cls;
  if (score >= 3){ word = 'RISK-ON';  cls = 'long'; }
  else if (score <= -3){ word = 'RISK-OFF'; cls = 'short'; }
  else { word = 'MIXED — SELECTIVE'; cls = 'aside'; }
  var why = 'score ' + (score > 0 ? '+' : '') + score + '/' + scoredTotal +
    (drivers.length ? ': ' + drivers.join(' · ') : ' — no directional drivers') +
    (zeroCount ? ' · ' + zeroCount + ' neutral/n-a' : '');
  return { score: score, word: word, why: why, cls: cls, rows: rows, scoredTotal: scoredTotal };
}

/* ---------------- UI ---------------- */

var RG_MEANING = {
  long:  '<b>What this means:</b> the backdrop favors alt longs and trend-following — liquidity (dollar/yields) and/or sentiment lean risk-on. Give longs more room and demand more from shorts. Regime is context, not a signal: per-symbol gates still decide entries.',
  short: '<b>What this means:</b> the backdrop favors shorts, hedges and reduced size — the dollar/yields/dominance mix is draining alt risk appetite. Tighten invalidations and treat counter-trend longs as suspect until the score improves.',
  aside: '<b>What this means:</b> no clean market-wide edge — trade selectively at reduced size and let per-symbol gates decide. Mixed tapes often precede regime shifts; re-check after the next daily close.'
};

function rgSetProg(el, f){
  if (!el) return;
  el.style.display = (f === null) ? 'none' : 'block';
  if (f !== null && el.firstElementChild) el.firstElementChild.style.width = (f*100).toFixed(1) + '%';
}

function rgRender(out, v, meta){
  if (!out) return;
  var html = '';
  if (meta && meta.total > 0 && meta.fails === meta.total){
    html += '<div class="note warn">All ' + meta.total + ' data sources unreachable — check network / ad-blocker, then REFRESH.</div>';
    html += '<div class="empty" style="margin-top:8px">No regime data available. Standing aside by default.</div>';
    out.innerHTML = html;
    return;
  }
  html += '<div class="ledger">';
  for (var i = 0; i < v.rows.length; i++){
    var r = v.rows[i];
    html += '<div class="lrow"><span class="gid">' + r.id + '</span>' +
            '<span class="gname">' + rgEsc(r.name) + '</span>' +
            '<span class="gdetail">' + rgEsc(r.detail) + '</span>' +
            '<span class="stamp ' + r.stampClass + '">' + (r.stamp === 'NA' ? 'N/A' : r.stamp) + '</span></div>';
  }
  html += '</div>';
  html += '<div class="verdict ' + v.cls + '"><div class="vword">' + rgEsc(v.word) + '</div>' +
          '<div class="vwhy">' + rgEsc(v.why) + '</div></div>';
  html += '<div class="note" style="margin-top:8px">' + (RG_MEANING[v.cls] || RG_MEANING.aside) + '</div>';
  if (meta && meta.fails > 0){
    html += '<div class="note warn" style="margin-top:6px">' + meta.fails + ' of ' + meta.total +
            ' sources unavailable — those gauges show N/A and score 0.</div>';
  }
  out.innerHTML = html;
}

async function rgRun(els){
  if (!els || !els.out) return;
  if (els.run) els.run.disabled = true;
  rgSetProg(els.prog, 0.08);
  if (els.stat) els.stat.textContent = 'scanning 7 gauges…';
  try{
    /* chunk 1: binance klines family + DXY (token-bucket paced upstream) */
    var c1 = await Promise.all([ rgFetchBtc(), rgFetchEthBtc(), rgFetchGold(), rgFetchDxy() ]);
    rgSetProg(els.prog, 0.45);
    await rgSleep(250); // gentle pacing before the external APIs
    /* chunk 2: CoinGecko + alternative.me + Yahoo-backed macro */
    var c2 = await Promise.all([ rgFetchBtcDominance(), rgFetchFng(), rgFetchUs10y() ]);
    rgSetProg(els.prog, 0.85);

    var components = {
      btc: c1[0], ethbtc: c1[1], gold: c1[2], dxy: c1[3],
      btcd: c2[0], fng: c2[1], us10y: c2[2]
    };
    var fails = 0;
    Object.keys(components).forEach(function(k){ if (!components[k]) fails++; });

    var v = regimeVerdict(components);
    rgRender(els.out, v, { fails: fails, total: 7 });
    if (els.stat) els.stat.textContent = 'updated ' + new Date().toISOString().slice(11, 19) +
      ' UTC · ' + (7 - fails) + '/7 sources ok · cached 60s';
    rgSetProg(els.prog, 1);
    setTimeout(function(){ rgSetProg(els.prog, null); }, 600);
  }catch(e){
    els.out.innerHTML = '<div class="note warn">regime scan failed: ' + rgEsc(e && e.message || e) + '</div>';
    if (els.stat) els.stat.textContent = 'scan failed';
    rgSetProg(els.prog, null);
  }finally{
    if (els.run) els.run.disabled = false;
  }
}

function mountRegime(el){
  if (!el) return;
  el.innerHTML =
    '<div class="panel">' +
      '<h2>MARKET REGIME <span>risk-on / risk-off composite · 7 gauges</span></h2>' +
      '<div class="row">' +
        '<button class="btn" id="regimeRun">REFRESH</button>' +
        '<span class="note" id="regimeStat">auto-runs on open</span>' +
      '</div>' +
      '<div class="prog" id="regimeProg"><i></i></div>' +
      '<div id="regimeOut" style="margin-top:10px"></div>' +
      '<div class="note" style="margin-top:10px">Scored gauges (±1 each): BTC vs 200EMA · ETH/BTC EMA20 slope · ' +
      'BTC dominance (&lt;50% alt-favorable, &gt;55% risk-off) · Fear &amp; Greed (&gt;60 / &lt;25) · ' +
      'DXY 20-day trend · US10Y 20-day trend. Gold is informational (hedge demand). ' +
      'Score ≥ +3 RISK-ON · ≤ −3 RISK-OFF · between = MIXED. N/A scores 0 — an honest dashboard shows holes.</div>' +
    '</div>';
  var els = {
    run:  el.querySelector('#regimeRun'),
    stat: el.querySelector('#regimeStat'),
    prog: el.querySelector('#regimeProg'),
    out:  el.querySelector('#regimeOut')
  };
  if (els.run) els.run.addEventListener('click', function(){ rgRun(els); });
  rgRun(els); // auto-run on mount
}

/* ---------------- exports + tab registration ---------------- */

W.regimeVerdict = regimeVerdict;
W.HG_tabs = W.HG_tabs || [];
W.HG_tabs.push({ id: 'regime', label: 'REGIME', mount: mountRegime });

})();
