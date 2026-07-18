/* =========================================================================
HARDGATE — oiflow.js
OI FLOW tab: deep positioning / squeeze scanner over the top 40 Binance
USDT-M perps by 24h turnover (>= $30M).

Per symbol it gathers:
  - current funding, percent units (binanceFunding -> lastFundingRate*100)
  - funding-rate z-score: fapi /fapi/v1/fundingRate?symbol=..&limit=90 ->
    zscoreLast(rates*100, 90) (zscoreLast comes from indicators2.js)
  - OI 24h % change (binanceOIHistory '1h' x25, first-to-last finite print)
  - price 24h % change (binanceTickers24h map, chg24)
  - taker buy/sell 24h mean (binanceTakerRatio '1h' x24)
  - retail long% (binanceLongShort '1h' x1, globalLongShortAccountRatio)

Classification is a PURE function —
  window.oiflowClassify({fundingZ, oiChg, pxChg, takerAvg, longPct})
    -> {dir:'LONG'|'SHORT'|null, score, evidence:[strings]}
so tests/test-oiflow.mjs can drive synthetic data through every branch.

Classic script, no build step. Loads AFTER binance.js and indicators2.js.
Never throws at load time; every external global is feature-checked and the
tab degrades to a graceful .note when the data layer is missing.
Registers itself via window.HG_tabs.push({id:'oiflow', label:'OI FLOW', mount})
— an integrator builds the nav button + pane and calls mount(el) once.
========================================================================= */
(function(){
'use strict';

var G = (typeof window !== 'undefined') ? window
      : (typeof globalThis !== 'undefined' ? globalThis : this);

/* ---------------- tunables (per brief) ---------------- */
var MIN_TURNOVER     = 30e6;    // $30M 24h quote turnover floor
var MAX_UNIVERSE     = 40;      // top N symbols by turnover
var PX_DEADZONE      = 0.5;     // |pxChg %| below this = dead
var OI_DEADZONE      = 2.0;     // |oiChg %| below this = dead
var FUND_Z_EXTREME   = 2.0;     // |fundingZ| >= this = crowded
var RETAIL_MAX_LONG  = 65;      // >= => retail max long (fade)
var RETAIL_MAX_SHORT = 35;      // <= => retail max short (fade)
var TAKER_BUY        = 1.05;    // >= => aggressive buyers
var TAKER_SELL       = 0.95;    // <= => aggressive sellers
var MIN_EVIDENCE     = 2;       // >=2 agreeing reads to emit a card
var FUND_HIST_LIMIT  = 90;      // funding prints in the z-score window
var CACHE_MS         = 60*1000;
var CHUNK            = 5;
var CHUNK_SLEEP_MS   = 120;
var FUND_HIST_URL    = 'https://fapi.binance.com/fapi/v1/fundingRate';

/* ---------------- formatters: reuse index.html helpers when present ---------------- */
function _fmtFb(n, d){ d = (d === undefined) ? 2 : d; return (n === null || n === undefined || !isFinite(n)) ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: 0 }); }
function _pxFb(n){ if (n === null || n === undefined || !isFinite(n)) return '—'; var a = Math.abs(n); var d = a >= 1000 ? 1 : a >= 100 ? 2 : a >= 1 ? 4 : a >= 0.01 ? 6 : 8; return Number(n).toLocaleString('en-US', { maximumFractionDigits: d }); }
function _pctFb(n, d){ d = (d === undefined) ? 3 : d; return isFinite(n) ? (n >= 0 ? '+' : '') + n.toFixed(d) + '%' : '—'; }
var PX    = (typeof px    === 'function') ? px    : _pxFb;
var FMT   = (typeof fmt   === 'function') ? fmt   : _fmtFb;
var PCT   = (typeof pct   === 'function') ? pct   : _pctFb;
var SLEEP = (typeof sleep === 'function') ? sleep : function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };

/* ---------------- tiny fetch/cache layer (binance.js discipline) ---------------- */
var __bucket = (typeof makeTokenBucket === 'function') ? makeTokenBucket(6, 6) : { take: function(){ return 0; } };
var __cache = new Map();

function __cacheGet(key){
  var h = __cache.get(key);
  return (h && (Date.now() - h.at) < CACHE_MS) ? h.val : undefined;
}
function __cachePut(key, val){
  if (val !== null && val !== undefined) __cache.set(key, { at: Date.now(), val: val }); // only cache successes
  return val;
}

async function __fetchJson(url, timeoutMs){
  var ctrl = new AbortController();
  var timer = setTimeout(function(){ ctrl.abort(); }, timeoutMs || 12000);
  try{
    var w = __bucket.take();
    if (w > 0) await new Promise(function(r){ setTimeout(r, Math.min(w, 2000)); });
    var res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  }catch(e){ return null; }
  finally{ clearTimeout(timer); }
}

/* Funding-rate z-score over the last 90 prints (percent units). Null when
   the history is unavailable/empty, zscoreLast is not loaded, or the window
   is not computable (NaN). Cached 60s per symbol. */
async function fundingZscore(sym){
  try{
    if (typeof zscoreLast !== 'function') return null;
    var key = 'fundhist|' + sym;
    var hit = __cacheGet(key); if (hit !== undefined) return hit;
    var raw = await __fetchJson(FUND_HIST_URL + '?symbol=' + encodeURIComponent(sym) + '&limit=' + FUND_HIST_LIMIT);
    if (!Array.isArray(raw) || !raw.length) return null;
    var rates = raw.map(function(r){ return (+r.fundingRate)*100; })
                   .filter(function(x){ return isFinite(x); });
    if (!rates.length) return null;
    var z = zscoreLast(rates, FUND_HIST_LIMIT);
    return __cachePut(key, isFinite(z) ? z : null);
  }catch(e){ return null; }
}

/* =========================================================================
PURE CLASSIFIER — the only export besides the HG_tabs registration.
Every field nullable; null/NaN/non-number inputs simply do not fire.
Deadzones: price ±0.5% / OI ±2% (inclusive thresholds fire).
Returns {dir, score, evidence, longEv, shortEv, regime, total}:
  dir      = majority side ('LONG'|'SHORT'|null on tie or no reads)
  score    = count of agreeing (majority-side) evidence
  evidence = majority-side evidence strings (exact spec labels first)
========================================================================= */
function oiflowClassify(d){
  d = d || {};
  function num(x){ return (typeof x === 'number' && isFinite(x)) ? x : null; }
  var fundingZ = num(d.fundingZ), oiChg = num(d.oiChg), pxChg = num(d.pxChg),
      takerAvg = num(d.takerAvg), longPct = num(d.longPct);
  var longEv = [], shortEv = [], regime = null;

  /* price x OI quadrant — both legs must be outside their deadzones */
  if (pxChg !== null && oiChg !== null){
    var up = pxChg >= PX_DEADZONE, dn = pxChg <= -PX_DEADZONE;
    var oiUp = oiChg >= OI_DEADZONE, oiDn = oiChg <= -OI_DEADZONE;
    var qdetail = ' · px ' + PCT(pxChg, 1) + ' / OI ' + PCT(oiChg, 1);
    if (up && oiUp){ regime = 'NEW LONGS (trend fuel)';        longEv.push(regime + qdetail); }
    else if (up && oiDn){ regime = 'SHORT COVERING (weak rally)'; shortEv.push(regime + qdetail); }
    else if (dn && oiUp){ regime = 'NEW SHORTS (trend fuel)';   shortEv.push(regime + qdetail); }
    else if (dn && oiDn){ regime = 'LONG FLUSH (capitulation)'; longEv.push(regime + qdetail); }
  }

  /* funding z-score crowding — fade the crowded side */
  if (fundingZ !== null){
    if (fundingZ >= FUND_Z_EXTREME)
      shortEv.push('CROWDED LONG (squeeze-down risk) · funding z +' + fundingZ.toFixed(2));
    else if (fundingZ <= -FUND_Z_EXTREME)
      longEv.push('CROWDED SHORT (squeeze-up risk) · funding z ' + fundingZ.toFixed(2));
  }

  /* retail positioning — contrarian fade */
  if (longPct !== null){
    if (longPct >= RETAIL_MAX_LONG)
      shortEv.push('RETAIL MAX LONG (fade) · ' + longPct.toFixed(1) + '% long');
    else if (longPct <= RETAIL_MAX_SHORT)
      longEv.push('RETAIL MAX SHORT (fade) · ' + longPct.toFixed(1) + '% long');
  }

  /* taker flow imbalance */
  if (takerAvg !== null){
    if (takerAvg >= TAKER_BUY)
      longEv.push('AGGRESSIVE BUYERS · taker ' + takerAvg.toFixed(3));
    else if (takerAvg <= TAKER_SELL)
      shortEv.push('AGGRESSIVE SELLERS · taker ' + takerAvg.toFixed(3));
  }

  var dir = longEv.length > shortEv.length ? 'LONG'
          : (shortEv.length > longEv.length ? 'SHORT' : null);
  var score = dir === 'LONG' ? longEv.length : (dir === 'SHORT' ? shortEv.length : 0);
  var evidence = dir === 'LONG' ? longEv.slice() : (dir === 'SHORT' ? shortEv.slice() : []);
  return {
    dir: dir, score: score, evidence: evidence,
    longEv: longEv, shortEv: shortEv, regime: regime,
    total: longEv.length + shortEv.length
  };
}

/* =========================================================================
Data gathering — per symbol, all legs in parallel, never throws.
Returns null only on TOTAL leg failure (caller counts + skips).
========================================================================= */
async function oiflowScanSymbol(sym, tick){
  try{
    var legs = await Promise.all([
      (typeof binanceFunding   === 'function') ? binanceFunding(sym)              : Promise.resolve(null),
      fundingZscore(sym),
      (typeof binanceOIHistory  === 'function') ? binanceOIHistory(sym, '1h', 25) : Promise.resolve(null),
      (typeof binanceTakerRatio === 'function') ? binanceTakerRatio(sym, '1h', 24): Promise.resolve(null),
      (typeof binanceLongShort  === 'function') ? binanceLongShort(sym, '1h', 1)  : Promise.resolve(null)
    ]);
    var fnd = legs[0], fz = legs[1], oih = legs[2], tk = legs[3], ls = legs[4];
    if (!fnd && fz === null && !oih && !tk && !ls) return null;

    /* OI 24h: pct change first-to-last finite print */
    var oiChg = null;
    if (oih && oih.series && oih.series.length >= 2){
      var first = null, last = null;
      for (var i = 0; i < oih.series.length; i++){
        if (isFinite(oih.series[i].oi)){
          if (first === null) first = oih.series[i].oi;
          last = oih.series[i].oi;
        }
      }
      if (first !== null && first > 0 && last !== null) oiChg = (last/first - 1)*100;
    }

    /* taker: mean buySellRatio over the 24 hourly prints */
    var takerAvg = null;
    if (tk && tk.series && tk.series.length){
      var s = 0, n = 0;
      for (var j = 0; j < tk.series.length; j++){
        var b = +tk.series[j].buySellRatio;
        if (isFinite(b)){ s += b; n++; }
      }
      if (n > 0) takerAvg = s/n;
    }

    return {
      sym: sym,
      price:      (fnd && isFinite(fnd.markPrice)) ? fnd.markPrice
                : ((tick && isFinite(tick.mark)) ? tick.mark : NaN),
      fundingPct: (fnd && isFinite(fnd.fundingPct)) ? fnd.fundingPct : null,
      fundingZ:   fz,
      oiChg:      oiChg,
      pxChg:      (tick && isFinite(tick.chg24)) ? tick.chg24 : null,
      takerAvg:   takerAvg,
      longPct:    (ls && ls.latest && isFinite(ls.latest.longPct)) ? ls.latest.longPct : null,
      turnoverUsd:(tick && isFinite(tick.turnoverUsd)) ? tick.turnoverUsd : null
    };
  }catch(e){ return null; }
}

/* ---------------- one-line trade plan, keyed off the lead evidence ---------------- */
function oiflowPlan(r){
  var ev = (r.cls.evidence && r.cls.evidence.length) ? r.cls.evidence[0] : '';
  var stopShort = 'stop above 24h high', stopLong = 'stop below 24h low';
  if (ev.indexOf('CROWDED LONG') === 0 || ev.indexOf('RETAIL MAX LONG') === 0)
    return 'fade crowd: short with ' + stopShort + ' — squeeze-down setup; size small until funding resets.';
  if (ev.indexOf('CROWDED SHORT') === 0 || ev.indexOf('RETAIL MAX SHORT') === 0)
    return 'fade crowd: long with ' + stopLong + ' — squeeze-up setup; size small until funding resets.';
  if (ev.indexOf('NEW LONGS') === 0)
    return 'trend fuel: long the next pullback with ' + stopLong + ' — OI confirms real positioning behind the move.';
  if (ev.indexOf('NEW SHORTS') === 0)
    return 'trend fuel: short the next rally with ' + stopShort + ' — OI confirms real positioning behind the move.';
  if (ev.indexOf('SHORT COVERING') === 0)
    return 'fade weak rally: short strength with ' + stopShort + ' — covering rallies run out of fuel.';
  if (ev.indexOf('LONG FLUSH') === 0)
    return 'capitulation watch: long only after a 1h base forms, ' + stopLong + '.';
  if (ev.indexOf('AGGRESSIVE BUYERS') === 0)
    return 'follow flow: long with ' + stopLong + ' — buyers in control of the tape.';
  if (ev.indexOf('AGGRESSIVE SELLERS') === 0)
    return 'follow flow: short with ' + stopShort + ' — sellers in control of the tape.';
  return (r.cls.dir === 'SHORT')
    ? 'short bias — confirm 4H structure first, ' + stopShort + '.'
    : 'long bias — confirm 4H structure first, ' + stopLong + '.';
}

/* ---------------- card renderer (scanner-cards pattern) ---------------- */
function cardHTML(r){
  var cls = r.cls;
  var dirLow = cls.dir.toLowerCase();
  var fundTxt = (r.fundingPct !== null) ? FMT(r.fundingPct, 4) + '%' : 'n/a';
  if (r.fundingZ !== null) fundTxt += ' · z ' + (r.fundingZ >= 0 ? '+' : '') + r.fundingZ.toFixed(2);
  var contra = cls.dir === 'LONG' ? cls.shortEv : cls.longEv;
  return '<div class="card ' + dirLow + '">'
    + '<div class="chead"><span class="sym">' + r.sym + '</span><span class="dir">' + cls.dir + ' · ' + cls.score + ' EVIDENCE</span></div>'
    + '<div class="mini">'
    + '<span class="k">mark</span><span>' + PX(r.price) + '</span>'
    + '<span class="k">24h change</span><span>' + (r.pxChg !== null ? PCT(r.pxChg, 2) : '—') + '</span>'
    + '<span class="k">funding 8h</span><span>' + fundTxt + '</span>'
    + '<span class="k">OI 24h Δ</span><span>' + (r.oiChg !== null ? PCT(r.oiChg, 1) : 'n/a') + '</span>'
    + '<span class="k">taker 24h avg</span><span>' + (r.takerAvg !== null ? FMT(r.takerAvg, 3) : 'n/a') + '</span>'
    + '<span class="k">retail long</span><span>' + (r.longPct !== null ? FMT(r.longPct, 1) + '%' : 'n/a') + '</span>'
    + '<span class="k">turnover 24h</span><span>' + (r.turnoverUsd !== null ? '$' + FMT(r.turnoverUsd/1e6, 0) + 'M' : '—') + '</span>'
    + '</div>'
    + '<div class="gates">'
    + cls.evidence.map(function(g){ return '<span class="gpip ok">' + g + '</span>'; }).join('')
    + contra.map(function(g){ return '<span class="gpip">' + g + '</span>'; }).join('')
    + '</div>'
    + '<div class="plan">' + oiflowPlan(r) + '</div>'
    + '</div>';
}

/* ---------------- tab UI ---------------- */
function setProg(el, f){
  var p = el.querySelector('#oiflowProg');
  if (!p) return;
  p.style.display = (f === null) ? 'none' : 'block';
  if (f !== null && p.firstElementChild) p.firstElementChild.style.width = (f*100).toFixed(1) + '%';
}

function depStatus(){
  var root = (typeof globalThis !== 'undefined') ? globalThis : G;
  var need = ['binancePerpUniverse', 'binanceTickers24h', 'binanceFunding',
              'binanceOIHistory', 'binanceTakerRatio', 'binanceLongShort', 'zscoreLast'];
  var missing = [];
  for (var i = 0; i < need.length; i++){
    if (typeof root[need[i]] !== 'function') missing.push(need[i]);
  }
  return missing;
}

async function runScan(el){
  var btn = el.querySelector('#oiflowRun'), stat = el.querySelector('#oiflowStat'),
      cards = el.querySelector('#oiflowCards'), empty = el.querySelector('#oiflowEmpty');
  if (!btn || !stat || !cards || !empty) return;
  btn.disabled = true; cards.innerHTML = ''; empty.style.display = 'none';
  stat.className = 'note';
  var t0 = Date.now();
  try{
    if (typeof binancePerpUniverse !== 'function' || typeof binanceTickers24h !== 'function'){
      stat.className = 'note warn';
      stat.textContent = 'Binance data layer (binance.js) not loaded — check script order.';
      return;
    }
    stat.textContent = 'loading Binance perp universe…';
    var res = await Promise.all([binancePerpUniverse(), binanceTickers24h()]);
    var perps = res[0] || [], ticks = res[1];
    if (!perps.length || !ticks){ stat.textContent = 'Binance universe unavailable (network issue?)'; return; }
    var uni = perps.filter(function(s){ return ticks[s] && ticks[s].turnoverUsd >= MIN_TURNOVER; })
                   .sort(function(a, b){ return ticks[b].turnoverUsd - ticks[a].turnoverUsd; })
                   .slice(0, MAX_UNIVERSE);
    if (!uni.length){
      stat.textContent = 'no perps above $30M 24h turnover right now';
      empty.style.display = 'block';
      return;
    }
    var results = [], failed = 0;
    for (var ci = 0; ci < uni.length; ci += CHUNK){
      var chunk = uni.slice(ci, ci + CHUNK);
      await Promise.all(chunk.map(async function(sym, k){
        var i = ci + k;
        setProg(el, (i+1)/uni.length);
        stat.textContent = 'scanning ' + (i+1) + '/' + uni.length + ' · ' + sym;
        try{
          var r = await oiflowScanSymbol(sym, ticks[sym]);
          if (!r){ failed++; return; }
          r.cls = oiflowClassify({ fundingZ: r.fundingZ, oiChg: r.oiChg, pxChg: r.pxChg,
                                   takerAvg: r.takerAvg, longPct: r.longPct });
          if (r.cls.dir && r.cls.score >= MIN_EVIDENCE) results.push(r);
        }catch(e){ failed++; }
      }));
      await SLEEP(CHUNK_SLEEP_MS);
    }
    results.sort(function(a, b){
      return (b.cls.score - a.cls.score) || ((b.turnoverUsd || 0) - (a.turnoverUsd || 0));
    });
    cards.innerHTML = results.map(cardHTML).join('');
    stat.textContent = 'done · ' + results.length + ' setups · universe ' + uni.length + ' perps ≥$30M'
      + (failed ? ' · ' + failed + ' symbols failed (skipped)' : '')
      + ' · ' + ((Date.now() - t0)/1000).toFixed(0) + 's · ' + new Date().toTimeString().slice(0, 5);
    if (!results.length) empty.style.display = 'block';
  }catch(e){
    stat.className = 'note warn';
    stat.textContent = 'oiflow scan failed: ' + (e && e.message ? e.message : e);
  }finally{
    setProg(el, null);
    btn.disabled = false;
  }
}

function mount(el){
  if (!el) return;
  try{
    el.innerHTML =
      '<div class="panel">'
      + '<h2>OI FLOW — positioning &amp; squeeze scanner <span>top 40 Binance perps ≥$30M · funding z(90) · OI Δ24h · taker 24h · retail</span></h2>'
      + '<div class="row"><button class="btn" id="oiflowRun">RUN SCAN</button>'
      + '<span class="note" id="oiflowStat"></span></div>'
      + '<div class="note" id="oiflowDeps" style="margin-top:8px"></div>'
      + '<div class="note" style="margin-top:8px">Evidence, not signals. Every card tallies independent positioning reads: '
      + '<b>price×OI quadrant</b> (new longs/shorts = trend fuel · covering/flush = fade), '
      + '<b>funding z-score</b> (|z| ≥ 2 over 90 prints = crowded side, squeeze risk), '
      + '<b>retail contrarian</b> (≥65% / ≤35% long = fade), '
      + '<b>taker imbalance</b> (24h mean ≥1.05 / ≤0.95). '
      + 'Direction = evidence majority, ≥2 agreeing reads required. Deadzones: price ±0.5%, OI ±2% — flat books fabricate nothing.</div>'
      + '<div class="prog" id="oiflowProg"><i></i></div>'
      + '</div>'
      + '<div class="cards" id="oiflowCards"></div>'
      + '<div class="empty" id="oiflowEmpty" style="display:none">No positioning edges right now — books are balanced.</div>';

    var deps = el.querySelector('#oiflowDeps');
    if (deps){
      var missing = depStatus();
      if (missing.length){
        deps.className = 'note warn';
        deps.textContent = 'missing globals: ' + missing.join(', ') + ' — those legs will sit out (load-order issue?).';
      }else{
        deps.textContent = 'data: binance.js fapi layer + funding history · zscore via indicators2.js · 60s cache · chunks of 5';
      }
    }
    var btn = el.querySelector('#oiflowRun');
    if (btn) btn.addEventListener('click', function(){ runScan(el); });
  }catch(e){ /* never throw at mount */ }
}

/* ---------------- registration ---------------- */
G.oiflowClassify = oiflowClassify;
G.HG_tabs = G.HG_tabs || [];
G.HG_tabs.push({ id: 'oiflow', label: 'OI FLOW', mount: function(el){ mount(el); } });

})();
