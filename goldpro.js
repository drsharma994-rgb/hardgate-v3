/* =========================================================================
HARDGATE — goldpro.js
GOLD PRO tab: professional gold context panel.

  1) STRUCTURE            gold 1D close vs EMA50/EMA200, 50/200 cross state
                          (crossedRecently, 15-bar window), 4H EMA20/50/100
                          cascade side.
  2) MACRO LEDGER         DXY 20d trend, US10Y trend, real-rate hint,
                          gold/silver ratio, PAXG funding (contrarian at
                          extremes), PAXG retail long% — every row stamped
                          BULL / BEAR / NEUT / N/A *for gold*.
  3) GOLD–DXY CORRELATION Frankfurter daily ECB fixes -> ICE DXY per day via
                          computeDXYfromRates (macro.js), aligned with gold
                          daily closes by UTC date string, Pearson over the
                          last 60 return pairs (correlation, indicators2.js).
                          Needs >= 30 overlapping pairs, else '—'.
  4) VERDICT              STRUCTURAL BULL / STRUCTURAL BEAR / NEUTRAL.

Classic script, loaded AFTER indicators.js / indicators2.js / binance.js /
macro.js. Never throws at load or run time: every external global is
feature-checked, every network call is async with an AbortController timeout,
and every panel degrades independently of the others.

Exports (and ONLY these): window.goldProVerdict (pure classifier, unit-tested)
plus the window.HG_tabs registration below.
========================================================================= */
(function(){
'use strict';

/* ======================== pure verdict classifier ========================
   Inputs (all nullable / missing-tolerant):
     goldAbove200  bool|null     1D close above the 200D EMA
     crossState    'GOLDEN'|'DEATH'|'NONE'|null   50/200 cross within 15 bars
     dxyTrend      'RISING'|'FALLING'|'FLAT'|null
     tnxTrend      'RISING'|'FALLING'|'FLAT'|null
     realRateHint  'TAILWIND'|'HEADWIND'|'NEUTRAL'|null
     corr          number|null   gold/DXY daily-return correlation
   Scoring: structure (200D side) +/-2, recent cross +/-1, each macro read
   +/-1. When gold and the dollar are decoupled (corr > -0.2) the macro reads
   carry half weight — gold is trading on flows/geopolitics, not the dollar.
   net >= +2.5 -> STRUCTURAL BULL, net <= -2.5 -> STRUCTURAL BEAR.          */
function goldProVerdict(opts){
  opts = opts || {};
  function norm(v){ return (typeof v === 'string') ? v.trim().toUpperCase() : null; }
  var above = (opts.goldAbove200 === true) ? true : ((opts.goldAbove200 === false) ? false : null);
  var cross = norm(opts.crossState);
  var dxy   = norm(opts.dxyTrend);
  var tnx   = norm(opts.tnxTrend);
  var hint  = norm(opts.realRateHint);
  var corr  = (typeof opts.corr === 'number' && isFinite(opts.corr)) ? opts.corr : null;

  var bull = 0, bear = 0;
  var bullWhy = [], bearWhy = [];

  if (above === true){ bull += 2; bullWhy.push('price above the 200D EMA'); }
  else if (above === false){ bear += 2; bearWhy.push('price below the 200D EMA'); }

  if (cross === 'GOLDEN'){ bull += 1; bullWhy.push('recent 50/200D golden cross'); }
  else if (cross === 'DEATH'){ bear += 1; bearWhy.push('recent 50/200D death cross'); }

  var decoupled = (corr !== null && corr > -0.2);
  var macroW = decoupled ? 0.5 : 1;
  if (dxy === 'FALLING'){ bull += macroW; bullWhy.push('DXY 20d trend falling'); }
  else if (dxy === 'RISING'){ bear += macroW; bearWhy.push('DXY 20d trend rising'); }
  if (tnx === 'FALLING'){ bull += macroW; bullWhy.push('US10Y yield falling'); }
  else if (tnx === 'RISING'){ bear += macroW; bearWhy.push('US10Y yield rising'); }
  if (hint === 'TAILWIND'){ bull += macroW; bullWhy.push('real-rate tailwind'); }
  else if (hint === 'HEADWIND'){ bear += macroW; bearWhy.push('real-rate headwind'); }

  var net = bull - bear;
  var word = (net >= 2.5) ? 'STRUCTURAL BULL' : ((net <= -2.5) ? 'STRUCTURAL BEAR' : 'NEUTRAL');

  var regime = decoupled ? ' Gold/DXY decoupled — macro reads at half weight.' : '';
  var why;
  if (!bullWhy.length && !bearWhy.length){
    why = 'Insufficient data — no structure or macro inputs available.' + regime;
  } else if (word === 'NEUTRAL'){
    var parts = [];
    if (bullWhy.length) parts.push('for: ' + bullWhy.join(', '));
    if (bearWhy.length) parts.push('against: ' + bearWhy.join(', '));
    why = 'Mixed evidence (' + parts.join(' | ') + ') — no structural edge.' + regime;
  } else {
    var lead = (word === 'STRUCTURAL BULL') ? bullWhy : bearWhy;
    var contra = (word === 'STRUCTURAL BULL') ? bearWhy : bullWhy;
    why = ((word === 'STRUCTURAL BULL') ? 'Aligned bull evidence: ' : 'Aligned bear evidence: ') + lead.join(', ') + '.';
    if (contra.length) why += ' Against: ' + contra.join(', ') + '.';
    why += regime;
  }
  return { word: word, why: why };
}

/* ============================ tiny helpers ============================ */
function esc(s){
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function fnum(n, dp){
  dp = (dp === undefined) ? 2 : dp;
  return (n === null || n === undefined || !isFinite(n)) ? 'n/a' : (+n).toFixed(dp);
}
function signed(n, dp){
  dp = (dp === undefined) ? 1 : dp;
  return (n === null || n === undefined || !isFinite(n)) ? 'n/a' : ((+n >= 0 ? '+' : '') + (+n).toFixed(dp));
}
/* px/fmt live in index.html inline — feature-check, fall back locally. */
function pxF(n){
  if (typeof px === 'function'){ try{ return px(n); }catch(e){} }
  return fnum(n, 2);
}
function kv(k, vHtml){
  return '<div class="kv"><span class="k">' + esc(k) + '</span><span class="v">' + vHtml + '</span></div>';
}
function lrow(gid, name, detail, stampCls, stampTxt){
  return '<div class="lrow"><span class="gid">' + esc(gid) + '</span><span class="gname">' + esc(name) + '</span>'
       + '<span class="gdetail">' + esc(detail) + '</span><span class="stamp ' + stampCls + '">' + esc(stampTxt) + '</span></div>';
}
var SRC_LABEL = { 'binance-paxg': 'BINANCE PAXG', 'twelvedata': 'TWELVE DATA', 'yahoo': 'YAHOO GC=F' };
function srcLabel(src){ return SRC_LABEL[src] || (src ? String(src).toUpperCase() : 'NONE'); }

function setNote(ui, msg, warn){
  if (!ui || !ui.note) return;
  ui.note.textContent = msg;
  ui.note.className = warn ? 'note warn' : 'note';
}
function setP(ui, f){
  if (!ui || !ui.prog) return;
  if (f === null){ ui.prog.style.display = 'none'; return; }
  ui.prog.style.display = 'block';
  var i = ui.prog.firstElementChild;
  if (i) i.style.width = (f*100).toFixed(1) + '%';
}

/* ================= Frankfurter daily DXY series (60s cache) ================= */
var __gpCorrCache = { at: 0, key: null, val: null };
async function fetchDxyRange(fromIso, toIso){
  var key = fromIso + '..' + toIso;
  if (__gpCorrCache.key === key && __gpCorrCache.val && (Date.now() - __gpCorrCache.at) < 60000) return __gpCorrCache.val;
  var url = 'https://api.frankfurter.dev/v1/' + key + '?base=USD&symbols=EUR,JPY,GBP,CAD,SEK,CHF';
  var ctrl = new AbortController();
  var timer = setTimeout(function(){ ctrl.abort(); }, 12000);
  var j = null;
  try{
    var res = await fetch(url, { signal: ctrl.signal });
    if (res && res.ok) j = await res.json();
  }catch(e){ j = null; }
  finally{ clearTimeout(timer); }
  if (!j || !j.rates) return null; // failures are NOT cached
  var out = {};
  var dts = Object.keys(j.rates).sort();
  for (var i = 0; i < dts.length; i++){
    var v = computeDXYfromRates(j.rates[dts[i]]);
    if (v !== null && isFinite(v)) out[dts[i]] = v;
  }
  // degenerate payloads (<30 fixes) are not cached — they would poison the
  // 60s cache and starve the >=30-pair correlation guard of a retry
  if (Object.keys(out).length >= 30) __gpCorrCache = { at: Date.now(), key: key, val: out };
  return out;
}

/* Align DXY fixes with gold daily closes by UTC date string, build simple
   returns on consecutive overlapping dates, Pearson over the last 60 pairs. */
function computeGoldDxyCorr(goldRows1d, dxyByDate){
  var gmap = {};
  for (var i = 0; i < goldRows1d.length; i++){
    var r = goldRows1d[i];
    if (!r || !isFinite(r.t) || !isFinite(r.c) || !(r.c > 0)) continue;
    gmap[new Date(r.t*1000).toISOString().slice(0, 10)] = r.c;
  }
  var dts = Object.keys(dxyByDate).sort();
  var dxyS = [], goldS = [], usedDts = [];
  for (var k = 0; k < dts.length; k++){
    var d = dts[k];
    if (gmap[d] !== undefined && isFinite(dxyByDate[d]) && dxyByDate[d] > 0){
      dxyS.push(dxyByDate[d]); goldS.push(gmap[d]); usedDts.push(d);
    }
  }
  var n = dxyS.length;
  var dxyR = new Array(n).fill(NaN), goldR = new Array(n).fill(NaN);
  var overlap = 0;
  for (var m = 1; m < n; m++){
    dxyR[m] = dxyS[m]/dxyS[m-1] - 1;
    goldR[m] = goldS[m]/goldS[m-1] - 1;
    if (isFinite(dxyR[m]) && isFinite(goldR[m])) overlap++;
  }
  var corr = NaN;
  if (overlap >= 30 && typeof correlation === 'function') corr = correlation(dxyR, goldR, 60);
  return {
    corr: (typeof corr === 'number') ? corr : NaN,
    overlap: overlap,
    from: usedDts.length ? usedDts[0] : null,
    to: usedDts.length ? usedDts[usedDts.length - 1] : null
  };
}
function corrInterpretation(c){
  if (!isFinite(c)) return '';
  if (c < -0.3) return 'Regime: classic inverse (macro-driven) — the dollar trend is the dominant gold driver right now.';
  if (c > -0.2) return 'Regime: decoupled (flows/geopolitics) — gold is trading on non-dollar drivers; macro reads carry less weight.';
  return 'Regime: weak inverse — transitional zone between macro-driven and flow-driven.';
}

/* ============================ structure state ============================ */
function lastCrossIdx(boolArr){
  for (var i = boolArr.length - 1; i > 0; i--){ if (boolArr[i]) return i; }
  return -1;
}
function structureState(rows1d, rows4h){
  var st = { ok: false, above200: null, distPct: null, crossState: null, crossAgo: null,
             cascade: 'N/A', lastClose: NaN, e50: NaN, e200: NaN };
  if (typeof ema !== 'function') return st;
  var closes = (rows1d || []).map(function(r){ return r.c; });
  var n = closes.length;
  if (n >= 2){
    st.lastClose = closes[n-1];
    var e50 = ema(closes, 50), e200 = ema(closes, 200);
    st.e50 = e50[n-1]; st.e200 = e200[n-1];
    if (isFinite(st.e200) && st.e200 > 0){
      st.above200 = st.lastClose > st.e200;
      st.distPct = (st.lastClose/st.e200 - 1)*100;
    }
    if (typeof crossOver === 'function' && typeof crossUnder === 'function' && typeof crossedRecently === 'function'){
      var co = crossOver(e50, e200), cu = crossUnder(e50, e200);
      var ig = lastCrossIdx(co), id = lastCrossIdx(cu);
      var recentG = crossedRecently(co, 15), recentD = crossedRecently(cu, 15);
      if (recentG && (!recentD || ig > id)){ st.crossState = 'GOLDEN'; st.crossAgo = (n-1) - ig; }
      else if (recentD){ st.crossState = 'DEATH'; st.crossAgo = (n-1) - id; }
      else st.crossState = 'NONE';
    }
    st.ok = true;
  }
  var c4 = (rows4h || []).map(function(r){ return r.c; });
  if (c4.length >= 100){
    var m = c4.length - 1;
    var a = ema(c4, 20)[m], b = ema(c4, 50)[m], d = ema(c4, 100)[m], cc = c4[m];
    if (isFinite(a) && isFinite(b) && isFinite(d)){
      if (cc > a && a > b && b > d) st.cascade = 'LONG';
      else if (cc < a && a < b && b < d) st.cascade = 'SHORT';
      else st.cascade = 'MIXED';
    }
  }
  return st;
}

/* ============================ panel renderers ============================ */
function renderStructurePanel(st, rows1d, rows4h, src){
  var h = '<div class="panel"><h2>STRUCTURE <span>gold 1D vs EMA50/200 · 50/200 cross (15d window) · 4H cascade</span></h2>';
  h += '<div class="row">'
     + '<span class="statuschip">source <b>' + esc(srcLabel(src)) + '</b></span>'
     + '<span class="statuschip">1D bars <b>' + (rows1d ? rows1d.length : 0) + '</b></span>'
     + '<span class="statuschip">4H bars <b>' + (rows4h ? rows4h.length : 0) + '</b></span></div>';
  if (!st.ok) return h + '<div class="note warn" style="margin-top:8px">gold candles unavailable or EMA helpers missing — structure cannot be computed.</div></div>';

  var sideCls = st.above200 === true ? 'pos' : (st.above200 === false ? 'neg' : '');
  var sideTxt = st.above200 === null ? 'n/a (need 200+ daily bars)'
              : '<span class="' + sideCls + '">' + (st.above200 ? 'ABOVE' : 'BELOW') + ' (' + signed(st.distPct, 1) + '%)</span>';
  var crossCls = st.crossState === 'GOLDEN' ? 'pos' : (st.crossState === 'DEATH' ? 'neg' : '');
  var crossTxt = st.crossState === 'GOLDEN' ? 'GOLDEN CROSS · ' + st.crossAgo + 'd ago'
              : (st.crossState === 'DEATH' ? 'DEATH CROSS · ' + st.crossAgo + 'd ago'
              : (st.crossState === 'NONE' ? 'none in last 15d' : 'n/a'));
  var cascCls = st.cascade === 'LONG' ? 'pos' : (st.cascade === 'SHORT' ? 'neg' : '');
  h += '<div style="margin-top:8px">'
     + kv('1D close', esc(pxF(st.lastClose)))
     + kv('EMA 50 (1D)', fnum(st.e50, 2))
     + kv('EMA 200 (1D)', fnum(st.e200, 2))
     + kv('price vs 200D', sideTxt)
     + kv('50/200 cross state', '<span class="' + crossCls + '">' + esc(crossTxt) + '</span>')
     + kv('4H cascade (close vs EMA20/50/100)', '<span class="' + cascCls + '">' + esc(st.cascade) + '</span>')
     + '</div></div>';
  return h;
}

function renderMacroPanel(macro, funding, ls){
  var rows = [];

  // M1 — DXY 20d trend (FALLING dollar = gold BULL)
  var dxy = (macro && macro.dxy) ? macro.dxy : null;
  if (dxy && isFinite(dxy.value)){
    var tr = dxy.trend20 || 'FLAT';
    rows.push(lrow('M1', 'DXY · dollar index (20d trend)',
      fnum(dxy.value, 2) + ' · ' + tr + (isFinite(dxy.change20Pct) ? ' (' + signed(dxy.change20Pct, 1) + '% over 20d)' : ''),
      tr === 'FALLING' ? 'pass' : (tr === 'RISING' ? 'veto' : 'na'),
      tr === 'FALLING' ? 'BULL' : (tr === 'RISING' ? 'BEAR' : 'NEUT')));
  } else rows.push(lrow('M1', 'DXY · dollar index (20d trend)', 'unavailable', 'na', 'N/A'));

  // M2 — US10Y trend (FALLING yields = gold BULL)
  var tnxTr = macro ? macro.tnxTrend : null;
  if (macro && isFinite(macro.tnx)){
    rows.push(lrow('M2', 'US 10Y yield (20d trend)',
      fnum(macro.tnx, 2) + '% · ' + (tnxTr || 'FLAT') + (isFinite(macro.tnxChange20Pct) ? ' (' + signed(macro.tnxChange20Pct, 1) + '% rel. 20d)' : ''),
      tnxTr === 'FALLING' ? 'pass' : (tnxTr === 'RISING' ? 'veto' : 'na'),
      tnxTr === 'FALLING' ? 'BULL' : (tnxTr === 'RISING' ? 'BEAR' : 'NEUT')));
  } else rows.push(lrow('M2', 'US 10Y yield (20d trend)', 'unavailable', 'na', 'N/A'));

  // M3 — real-rate hint
  var hint = macro ? macro.realRateHint : null;
  rows.push(lrow('M3', 'Real-rate hint (DXY × yields)',
    hint === 'TAILWIND' ? 'TAILWIND — dollar and yields falling together'
      : (hint === 'HEADWIND' ? 'HEADWIND — dollar and yields rising together' : (hint === 'NEUTRAL' ? 'NEUTRAL — mixed macro currents' : 'unavailable')),
    hint === 'TAILWIND' ? 'pass' : (hint === 'HEADWIND' ? 'veto' : 'na'),
    hint === 'TAILWIND' ? 'BULL' : (hint === 'HEADWIND' ? 'BEAR' : (hint === 'NEUTRAL' ? 'NEUT' : 'N/A'))));

  // M4 — gold/silver ratio regime (informational, not a directional stamp)
  var gsr = macro ? macro.goldSilverRatio : null;
  if (isFinite(gsr)){
    rows.push(lrow('M4', 'Gold/Silver ratio',
      fnum(gsr, 1) + (gsr > 80 ? ' · >80 — silver historically undervalued; risk-off regime'
                    : (gsr < 70 ? ' · <70 — silver relatively rich; risk-on regime' : ' · mid-range')),
      'na', 'INFO'));
  } else rows.push(lrow('M4', 'Gold/Silver ratio', 'unavailable', 'na', 'N/A'));

  // M5 — PAXG funding (extremes read contrarian; percent units per 8h)
  if (funding && isFinite(funding.fundingPct)){
    var f = funding.fundingPct;
    rows.push(lrow('M5', 'PAXG perp funding (8h)',
      signed(f, 4) + '% / 8h' + (f >= 0.05 ? ' — longs crowded: contrarian bearish lean'
                              : (f <= -0.05 ? ' — shorts crowded: contrarian bullish lean' : ' — normal range')),
      f >= 0.05 ? 'veto' : (f <= -0.05 ? 'pass' : 'na'),
      f >= 0.05 ? 'BEAR' : (f <= -0.05 ? 'BULL' : 'NEUT')));
  } else rows.push(lrow('M5', 'PAXG perp funding (8h)', 'unavailable', 'na', 'N/A'));

  // M6 — PAXG retail positioning (global long/short accounts, 1h)
  var lp = (ls && ls.latest && isFinite(ls.latest.longPct)) ? ls.latest.longPct : null;
  if (lp !== null){
    rows.push(lrow('M6', 'PAXG retail long % (1h)',
      fnum(lp, 0) + '% long' + (lp >= 60 ? ' — retail heavily long: contrarian bearish lean'
                             : (lp <= 40 ? ' — retail heavily short: contrarian bullish lean' : ' — balanced')),
      lp >= 60 ? 'veto' : (lp <= 40 ? 'pass' : 'na'),
      lp >= 60 ? 'BEAR' : (lp <= 40 ? 'BULL' : 'NEUT')));
  } else rows.push(lrow('M6', 'PAXG retail long % (1h)', 'unavailable', 'na', 'N/A'));

  return '<div class="panel"><h2>MACRO LEDGER <span>stamps read for gold: BULL tailwind · BEAR headwind · NEUT/INFO · N/A</span></h2>'
       + '<div class="ledger">' + rows.join('') + '</div></div>';
}

function renderCorrPanel(cr, corrErr){
  var h = '<div class="panel"><h2>GOLD–DXY CORRELATION <span>Pearson on daily returns · last 60 pairs · Frankfurter fixes vs gold close</span></h2>';
  if (corrErr) return h + '<div class="note warn">' + esc(corrErr) + '</div></div>';
  if (!isFinite(cr.corr)){
    return h + '<div class="row"><span class="big">—</span>'
         + '<span class="statuschip">pairs <b>' + cr.overlap + '</b></span></div>'
         + '<div class="note" style="margin-top:6px">insufficient overlap: ' + cr.overlap + ' return pairs (need ≥ 30)'
         + (cr.from ? ' across ' + esc(cr.from) + ' → ' + esc(cr.to) : '') + '.</div></div>';
  }
  return h + '<div class="row"><span class="big">' + cr.corr.toFixed(2) + '</span>'
       + '<span class="statuschip">pairs <b>' + Math.min(cr.overlap, 60) + '</b></span>'
       + '<span class="statuschip">window <b>' + esc(cr.from) + ' → ' + esc(cr.to) + '</b></span></div>'
       + '<div class="note" style="margin-top:6px">' + esc(corrInterpretation(cr.corr)) + '</div></div>';
}

function renderVerdictPanel(v){
  var cls = v.word === 'STRUCTURAL BULL' ? 'long' : (v.word === 'STRUCTURAL BEAR' ? 'short' : 'aside');
  return '<div class="panel"><h2>VERDICT <span>structural gold bias — context, not a trade signal</span></h2>'
       + '<div class="verdict ' + cls + '"><span class="vword">' + esc(v.word) + '</span><span class="vwhy">' + esc(v.why) + '</span></div>'
       + '<div class="note" style="margin-top:8px">Context panel for orientation only — not financial advice.</div></div>';
}

/* ============================ scan orchestrator ============================ */
async function runGoldPro(ui){
  if (!ui || ui.running) return;
  ui.running = true;
  if (ui.btn) ui.btn.disabled = true;
  try{
    setNote(ui, 'fetching gold candles (1D ×400, 4H ×200)…');
    setP(ui, 0.05);

    var g1d = { rows: [], source: null }, g4h = { rows: [], source: null };
    if (typeof getGoldCandles === 'function'){
      try{ var a = await getGoldCandles('1d', 400); if (a && a.rows) g1d = a; }catch(e){}
      setP(ui, 0.22);
      try{ var b = await getGoldCandles('4h', 200); if (b && b.rows) g4h = b; }catch(e){}
    }
    setP(ui, 0.35);
    setNote(ui, 'fetching macro dashboard + PAXG perp sentiment…');

    var macro = null, funding = null, ls = null;
    var jobs = [];
    if (typeof getGoldMacro === 'function') jobs.push(Promise.resolve(getGoldMacro()).then(function(m){ macro = m; }, function(){}));
    if (typeof binanceFunding === 'function') jobs.push(Promise.resolve(binanceFunding('PAXGUSDT')).then(function(f){ funding = f; }, function(){}));
    if (typeof binanceLongShort === 'function') jobs.push(Promise.resolve(binanceLongShort('PAXGUSDT', '1h', 1)).then(function(l){ ls = l; }, function(){}));
    if (jobs.length){ try{ await Promise.all(jobs); }catch(e){} }
    setP(ui, 0.6);

    var cr = { corr: NaN, overlap: 0, from: null, to: null }, corrErr = null;
    if (typeof computeDXYfromRates !== 'function') corrErr = 'computeDXYfromRates missing (macro.js) — correlation skipped.';
    else if (typeof correlation !== 'function') corrErr = 'correlation missing (indicators2.js) — correlation skipped.';
    else if (typeof fetch !== 'function') corrErr = 'fetch unavailable — correlation skipped.';
    else if (!g1d.rows.length) corrErr = 'no gold daily closes — correlation skipped.';
    else{
      setNote(ui, 'fetching Frankfurter FX fixes (~90d) for the DXY correlation…');
      var toIso = new Date().toISOString().slice(0, 10);
      var fromIso = new Date(Date.now() - 90*86400000).toISOString().slice(0, 10);
      var dxyByDate = await fetchDxyRange(fromIso, toIso);
      if (!dxyByDate || !Object.keys(dxyByDate).length) corrErr = 'Frankfurter range fetch failed or returned no rates — correlation unavailable.';
      else cr = computeGoldDxyCorr(g1d.rows, dxyByDate);
    }
    setP(ui, 0.85);
    setNote(ui, 'rendering…');

    var st = structureState(g1d.rows, g4h.rows);
    var verdict = goldProVerdict({
      goldAbove200: st.above200,
      crossState: st.crossState,
      dxyTrend: (macro && macro.dxy) ? macro.dxy.trend20 : null,
      tnxTrend: macro ? macro.tnxTrend : null,
      realRateHint: macro ? macro.realRateHint : null,
      corr: isFinite(cr.corr) ? cr.corr : null
    });

    var src = g1d.source || g4h.source || null;
    if (ui.srcchip) ui.srcchip.textContent = 'SRC: ' + srcLabel(src);

    if (!g1d.rows.length && !macro && !funding && !ls && corrErr){
      ui.out.innerHTML = '<div class="empty">No gold context data available — every upstream source (gold candles, macro dashboard, PAXG perp, Frankfurter) is unreachable. Check network / API keys, then re-run.</div>';
      setNote(ui, 'all sources unavailable — showing empty state.', true);
      setP(ui, null);
      return;
    }

    ui.out.innerHTML = renderStructurePanel(st, g1d.rows, g4h.rows, src)
                     + renderMacroPanel(macro, funding, ls)
                     + renderCorrPanel(cr, corrErr)
                     + renderVerdictPanel(verdict);

    var degraded = [];
    if (!g1d.rows.length) degraded.push('gold candles');
    if (!macro) degraded.push('macro');
    if (corrErr) degraded.push('correlation');
    setNote(ui, 'done · ' + new Date().toISOString().slice(11, 19) + ' UTC'
      + (degraded.length ? ' — degraded: ' + degraded.join(', ') + ' unavailable' : ''), degraded.length > 0);
    setP(ui, 1);
    setTimeout(function(){ setP(ui, null); }, 600);
  }catch(e){
    try{
      setNote(ui, 'unexpected error: ' + ((e && e.message) ? e.message : String(e)), true);
      setP(ui, null);
    }catch(_){}
  }finally{
    ui.running = false;
    if (ui.btn) ui.btn.disabled = false;
  }
}

/* ============================ tab registration ============================ */
function mount(el){
  if (!el) return;
  el.innerHTML =
    '<div class="panel">'
    + '<h2>GOLD PRO <span>structure · macro ledger · dxy correlation · verdict</span></h2>'
    + '<div class="row">'
    + '<button class="btn" data-gp="run">RUN GOLD PRO</button>'
    + '<span class="chip on" data-gp="srcchip">SRC: —</span>'
    + '</div>'
    + '<div class="note" data-gp="note">idle — pulls gold 1D/4H candles, the macro dashboard (DXY / US10Y / silver / real-rate hint), PAXG perp sentiment and a 90-day gold/DXY correlation.</div>'
    + '<div class="prog" data-gp="prog"><i></i></div>'
    + '<div data-gp="out"></div>'
    + '</div>';

  var ui = {
    btn: el.querySelector('[data-gp="run"]'),
    note: el.querySelector('[data-gp="note"]'),
    prog: el.querySelector('[data-gp="prog"]'),
    out: el.querySelector('[data-gp="out"]'),
    srcchip: el.querySelector('[data-gp="srcchip"]'),
    running: false
  };

  var missing = [];
  if (typeof getGoldCandles !== 'function') missing.push('getGoldCandles(macro.js)');
  if (typeof getGoldMacro !== 'function') missing.push('getGoldMacro(macro.js)');
  if (typeof ema !== 'function') missing.push('ema(indicators.js)');
  if (typeof correlation !== 'function') missing.push('correlation(indicators2.js)');
  if (typeof computeDXYfromRates !== 'function') missing.push('computeDXYfromRates(macro.js)');
  if (missing.length) setNote(ui, 'missing globals: ' + missing.join(', ') + ' — affected panels will degrade gracefully.', true);

  if (ui.btn) ui.btn.addEventListener('click', function(){ return runGoldPro(ui); });
}

if (typeof window !== 'undefined'){
  window.goldProVerdict = goldProVerdict;
  window.HG_tabs = window.HG_tabs || [];
  window.HG_tabs.push({ id: 'goldpro', label: 'GOLD PRO', mount: mount });
}
})();
