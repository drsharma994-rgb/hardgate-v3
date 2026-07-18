/* =========================================================================
HARDGATE — squeeze.js
SQUEEZE tab: TTM-squeeze + Donchian-breakout scanner on the Binance perp
universe (4H signals, 1D trend filter).

Classic-script module, no build step. Loads AFTER indicators.js,
indicators2.js and binance.js; registers itself on window.HG_tabs — an
integrator creates the nav button + pane and calls mount(el) once.

Strategy
  PRIMARY  — ttmSqueeze(4h):
             (a) fired within the last 3 bars (firedAgo 0..2) + momentum
                 sign => FIRED_LONG / FIRED_SHORT candidate, only full
                 marks when the 1D trend agrees (close vs ema20 AND ema20
                 vs ema50 side; disagreement marks the card AGAINST TREND
                 and ranks it lower) and the fire-bar participation
                 volZ(4h,20) >= 0.5 (noted if unmet, never a hard veto);
             (b) squeeze ON for >= 3 consecutive bars right now =>
                 BUILDING watchlist card (no direction).
  SECONDARY— Donchian(20) 4h breakout on the last bar:
             close[n-1] > donchian.up[n-2] (LONG) / < donchian.lo[n-2]
             (SHORT) with current-bar volZ >= 1 => breakout card.
  PLAN     — entry = last close, stop = 1.5 * ATR(14) against direction,
             T1 = 2R, T2 = 3.5R.

Network discipline: all data via binance.js globals (10s AbortController
timeout + 60s cache inside that layer, so this module adds no cache of its
own); per-symbol failures are counted and skipped; symbols are fetched in
chunks of 5 with a small sleep between chunks.

Pure classifier exposed as window.squeezeClassify(rows4h, rows1d) =>
  { state:'FIRED_LONG'|'FIRED_SHORT'|'BUILDING'|'NONE',
    firedAgo,        // bars since the most recent fire inside the 3-bar window; null if none
    momentum,        // ttm momentum at the fire bar (fired) / last bar (building) / NaN
    trendAgree,      // true | false | null (1d trend unknown or no direction)
    volZ,            // volume z at the fire bar (fired) / current bar (building,
                     // donchian-break results) / NaN otherwise
    donchianBreak }  // 'LONG' | 'SHORT' | null (price break + current-bar volZ >= 1)
Never throws; unknown/short/degenerate input => state 'NONE'.
========================================================================= */
(function(){
'use strict';

/* ---------------- thresholds / tuning ---------------- */
var FIRE_WINDOW   = 3;      // a fire counts if it happened within the last 3 bars (firedAgo 0..2)
var BUILD_MIN_ON  = 3;      // consecutive squeeze-on bars required for BUILDING
var VOL_CONFIRM_Z = 0.5;    // fire-bar participation confirm (soft, never a veto)
var VOLZ_LOOK     = 20;
var DC_LEN        = 20;     // donchian length
var DC_BREAK_Z    = 1;      // current-bar volume z required for a donchian breakout
var ATR_LEN       = 14;
var STOP_ATR      = 1.5, T1_R = 2, T2_R = 3.5;
var MIN_TURNOVER  = 30e6;   // $30M 24h quote-volume floor
var MAX_UNIVERSE  = 60;
var KL_4H_LIMIT   = 220, KL_1D_LIMIT = 120;
var CHUNK         = 5, CHUNK_SLEEP_MS = 120;

/* ---------------- tiny local helpers (no DOM touched at load time) ---------------- */
function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
function esc(s){ return String(s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
/* px/fmt live in index.html inline code; resolve lazily, fall back locally. */
function pxF(n){
  if (typeof px === 'function') return px(n);
  if (n === null || n === undefined || isNaN(n)) return '—';
  var a = Math.abs(n);
  var d = a >= 1000 ? 1 : a >= 100 ? 2 : a >= 1 ? 4 : a >= 0.01 ? 6 : 8;
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: d });
}
function fmtF(n, d){
  if (typeof fmt === 'function') return fmt(n, d);
  if (n === null || n === undefined || isNaN(n)) return '—';
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: (d === undefined ? 2 : d) });
}

/* ---------------- pure classification ---------------- */
/* 1D trend side: close vs ema20 AND ema20 vs ema50.
   Returns 'UP' | 'DOWN' | 'MIXED' | null (unknown / insufficient data). */
function dailyTrend(rows1d){
  if (typeof ema !== 'function') return null;
  if (!Array.isArray(rows1d) || rows1d.length < 2) return null;
  var closes = new Array(rows1d.length);
  for (var i = 0; i < rows1d.length; i++){
    var r = rows1d[i];
    closes[i] = (r && isFinite(r.c)) ? r.c : NaN;
  }
  var e20 = ema(closes, 20), e50 = ema(closes, 50);
  var k = closes.length - 1, c = closes[k];
  if (!isFinite(c) || !isFinite(e20[k]) || !isFinite(e50[k])) return null;
  if (c > e20[k] && e20[k] > e50[k]) return 'UP';
  if (c < e20[k] && e20[k] < e50[k]) return 'DOWN';
  return 'MIXED';
}

function noneResult(dBreak){
  return { state:'NONE', firedAgo:null, momentum:NaN, trendAgree:null, volZ:NaN,
           donchianBreak: (dBreak === undefined ? null : dBreak) };
}

function squeezeClassify(rows4h, rows1d){
  if (typeof ttmSqueeze !== 'function' || typeof donchian !== 'function' ||
      typeof volZ !== 'function' || typeof ema !== 'function') return noneResult();
  if (!Array.isArray(rows4h) || rows4h.length < 2) return noneResult();
  var n = rows4h.length;
  var last = rows4h[n-1];
  if (!last || !isFinite(last.c)) return noneResult();

  var ttm = ttmSqueeze(rows4h);

  /* most recent fire inside the last FIRE_WINDOW bars (indices n-FIRE_WINDOW .. n-1) */
  var firedIdx = -1;
  for (var i = Math.max(0, n - FIRE_WINDOW); i < n; i++){ if (ttm.fired[i]) firedIdx = i; }
  var firedAgo = (firedIdx >= 0) ? (n - 1 - firedIdx) : null;

  /* donchian breakout on the last bar, gated by current-bar participation */
  var dBreak = null;
  var vzNow = volZ(rows4h, VOLZ_LOOK);
  var dc = donchian(rows4h, DC_LEN);
  if (isFinite(dc.up[n-2]) && isFinite(dc.lo[n-2]) && isFinite(vzNow) && vzNow >= DC_BREAK_Z){
    if (last.c > dc.up[n-2]) dBreak = 'LONG';
    else if (last.c < dc.lo[n-2]) dBreak = 'SHORT';
  }

  var trend = dailyTrend(rows1d);

  /* (a) fired within the window + momentum sign => directional candidate.
     Fire takes precedence over BUILDING when both are present. */
  if (firedIdx >= 0){
    var mom = ttm.momentum[firedIdx];
    var out = { state:'NONE', firedAgo:firedAgo, momentum:mom, trendAgree:null,
                volZ: volZ(rows4h.slice(0, firedIdx+1), VOLZ_LOOK), donchianBreak:dBreak };
    if (isFinite(mom) && mom > 0){
      out.state = 'FIRED_LONG';
      out.trendAgree = (trend === null) ? null : (trend === 'UP');
    } else if (isFinite(mom) && mom < 0){
      out.state = 'FIRED_SHORT';
      out.trendAgree = (trend === null) ? null : (trend === 'DOWN');
    }
    /* momentum exactly 0 / NaN: directionless fire -> state stays NONE,
       but firedAgo/momentum are still reported for observability. */
    return out;
  }

  /* (b) squeeze ON now for >= BUILD_MIN_ON consecutive bars => BUILDING */
  if (ttm.on[n-1]){
    var run = 0;
    for (var j = n - 1; j >= 0 && ttm.on[j]; j--) run++;
    if (run >= BUILD_MIN_ON){
      return { state:'BUILDING', firedAgo:null, momentum:ttm.momentum[n-1], trendAgree:null,
               volZ: vzNow, donchianBreak:dBreak };
    }
  }

  var none = noneResult(dBreak);
  if (dBreak) none.volZ = vzNow; /* breakout volume context */
  return none;
}

/* ---------------- scanner (UI) ---------------- */
function planFor(dir, rows4h){
  var n = rows4h.length;
  var entry = rows4h[n-1].c;
  var a = (typeof atr === 'function') ? atr(rows4h, ATR_LEN)[n-1] : NaN;
  if (!isFinite(entry) || !isFinite(a) || a <= 0) return null;
  var stop = (dir === 'long') ? entry - STOP_ATR * a : entry + STOP_ATR * a;
  var R = Math.abs(entry - stop);
  var t1 = (dir === 'long') ? entry + T1_R * R : entry - T1_R * R;
  var t2 = (dir === 'long') ? entry + T2_R * R : entry - T2_R * R;
  return { entry: entry, stop: stop, t1: t1, t2: t2 };
}

function planHTML(dir, rows4h, extra){
  var p = planFor(dir, rows4h);
  var s = p
    ? 'entry <b>' + pxF(p.entry) + '</b> · stop <b>' + pxF(p.stop) + '</b> (' + STOP_ATR + '×ATR' + ATR_LEN + ')'
      + ' · T1 <b>' + pxF(p.t1) + '</b> (' + T1_R + 'R) · T2 <b>' + pxF(p.t2) + '</b> (' + T2_R + 'R)'
    : 'plan n/a (ATR not computable on this history)';
  if (extra) s += '. ' + extra + '.';
  return '<div class="plan">' + s + '</div>';
}

/* sort: fired+trend-agree+vol-confirm first, then other fired, then building,
   then donchian breakouts (secondary strategy ranks last). */
function rankOf(r){
  if (r.kind === 'fired'){
    var volOk = isFinite(r.cls.volZ) && r.cls.volZ >= VOL_CONFIRM_Z;
    return (r.cls.trendAgree === true && volOk) ? 0 : 1;
  }
  if (r.kind === 'build') return 2;
  return 3;
}

function cardHTML(r){
  var cls = r.cls, tick = r.tick;
  var turnover = tick ? '$' + fmtF(tick.turnoverUsd / 1e6, 0) + 'M' : '—';
  var lastC = r.rows4h[r.rows4h.length - 1].c;

  if (r.kind === 'build'){
    return '<div class="card">'
      + '<div class="chead"><span class="sym">' + esc(r.sym) + '</span><span class="dir">BUILDING · WATCH</span></div>'
      + '<div class="mini">'
      + '<span class="k">last</span><span>' + pxF(lastC) + '</span>'
      + '<span class="k">squeeze on-bars</span><span>' + r.onRun + '</span>'
      + '<span class="k">momentum (now)</span><span>' + (isFinite(cls.momentum) ? fmtF(cls.momentum, 1) : '—') + '</span>'
      + '<span class="k">vol z (now)</span><span>' + (isFinite(cls.volZ) ? fmtF(cls.volZ, 2) : '—') + '</span>'
      + '<span class="k">turnover 24h</span><span>' + turnover + '</span>'
      + '</div>'
      + '<div class="gates"><span class="gpip ok">BB INSIDE KC ×' + r.onRun + '</span>'
      + (cls.donchianBreak ? '<span class="gpip ok">DC' + DC_LEN + ' BREAK ' + cls.donchianBreak + '</span>' : '')
      + '</div>'
      + '<div class="plan">Squeeze building — Bollinger inside Keltner for ' + r.onRun
      + ' consecutive 4H bars. No direction yet; wait for the fire bar + momentum sign.</div>'
      + '</div>';
  }

  var dirUp = r.dir.toUpperCase();

  if (r.kind === 'fired'){
    var volOk = isFinite(cls.volZ) && cls.volZ >= VOL_CONFIRM_Z;
    var chips = '<span class="gpip ok">FIRED ' + cls.firedAgo + 'B AGO</span>'
      + '<span class="gpip ok">MOM ' + (cls.momentum > 0 ? '+' : '-') + '</span>';
    var notes = [];
    if (cls.trendAgree === true) chips += '<span class="gpip ok">1D TREND AGREE</span>';
    else if (cls.trendAgree === false){ chips += '<span class="gpip">AGAINST TREND</span>'; notes.push('1D trend disagrees — size down or skip'); }
    else chips += '<span class="gpip">1D TREND N/A</span>';
    if (volOk) chips += '<span class="gpip ok">VOL CONFIRM z=' + fmtF(cls.volZ, 2) + '</span>';
    else { chips += '<span class="gpip">VOL WEAK z=' + (isFinite(cls.volZ) ? fmtF(cls.volZ, 2) : 'n/a') + '</span>'; notes.push('participation below z=' + VOL_CONFIRM_Z + ' on the fire bar'); }
    if (cls.donchianBreak) chips += '<span class="gpip ok">DC' + DC_LEN + ' BREAK ' + cls.donchianBreak + '</span>';
    var trendTxt = cls.trendAgree === true ? 'agree' : (cls.trendAgree === false ? 'AGAINST' : 'n/a');
    return '<div class="card ' + r.dir + '">'
      + '<div class="chead"><span class="sym">' + esc(r.sym) + '</span><span class="dir">' + dirUp + ' · SQZ FIRED'
      + (cls.trendAgree === false ? ' · AGAINST TREND' : '') + '</span></div>'
      + '<div class="mini">'
      + '<span class="k">last</span><span>' + pxF(lastC) + '</span>'
      + '<span class="k">fired</span><span>' + cls.firedAgo + ' bar' + (cls.firedAgo === 1 ? '' : 's') + ' ago</span>'
      + '<span class="k">momentum @fire</span><span class="' + (cls.momentum > 0 ? 'pos' : 'neg') + '">' + fmtF(cls.momentum, 1) + '</span>'
      + '<span class="k">vol z @fire</span><span>' + (isFinite(cls.volZ) ? fmtF(cls.volZ, 2) : '—') + '</span>'
      + '<span class="k">1d trend</span><span>' + trendTxt + '</span>'
      + '<span class="k">turnover 24h</span><span>' + turnover + '</span>'
      + '</div>'
      + '<div class="gates">' + chips + '</div>'
      + planHTML(r.dir, r.rows4h, notes.join('; '))
      + '</div>';
  }

  /* kind === 'break' */
  var dUp = cls.donchianBreak === 'LONG';
  return '<div class="card ' + r.dir + '">'
    + '<div class="chead"><span class="sym">' + esc(r.sym) + '</span><span class="dir">' + dirUp + ' · DC' + DC_LEN + ' BREAKOUT</span></div>'
    + '<div class="mini">'
    + '<span class="k">last</span><span>' + pxF(lastC) + '</span>'
    + '<span class="k">broke</span><span>' + (dUp ? 'above' : 'below') + ' ' + pxF(r.dcLevel) + '</span>'
    + '<span class="k">vol z (now)</span><span>' + (isFinite(cls.volZ) ? fmtF(cls.volZ, 2) : '—') + '</span>'
    + '<span class="k">turnover 24h</span><span>' + turnover + '</span>'
    + '</div>'
    + '<div class="gates"><span class="gpip ok">CLOSE ' + (dUp ? '&gt;' : '&lt;') + ' DC' + DC_LEN + ' ' + (dUp ? 'UP' : 'LO') + '</span>'
    + '<span class="gpip ok">VOL z≥' + DC_BREAK_Z + '</span>'
    + (cls.state === 'BUILDING' ? '<span class="gpip">SQZ BUILDING</span>' : '')
    + '</div>'
    + planHTML(r.dir, r.rows4h, 'Donchian breakout — momentum continuation')
    + '</div>';
}

function mount(el){
  if (!el) return;
  var missing = [];
  if (typeof binancePerpUniverse !== 'function') missing.push('binancePerpUniverse');
  if (typeof binanceTickers24h !== 'function') missing.push('binanceTickers24h');
  if (typeof binanceKlines !== 'function') missing.push('binanceKlines');
  if (typeof ttmSqueeze !== 'function') missing.push('ttmSqueeze');
  if (typeof donchian !== 'function') missing.push('donchian');
  if (typeof volZ !== 'function') missing.push('volZ');
  if (typeof ema !== 'function') missing.push('ema');
  if (typeof atr !== 'function') missing.push('atr');

  el.innerHTML = '<div class="panel">'
    + '<h2>Squeeze Scanner <span>TTM squeeze 4H · fired + building · Donchian ' + DC_LEN + ' breakout · 1D trend filter</span></h2>'
    + '<div class="row"><button class="btn" id="sqRun">FIND SQUEEZES</button>'
    + '<span class="note" id="sqStat">idle — Binance perps ≥ $' + fmtF(MIN_TURNOVER / 1e6, 0) + 'M turnover, top ' + MAX_UNIVERSE + '</span></div>'
    + '<div class="prog" id="sqProg"><i></i></div>'
    + '<div class="cards" id="sqCards"></div>'
    + '<div class="empty" id="sqEmpty" style="display:none">No squeezes fired, building, or Donchian breakouts right now.</div>'
    + '</div>';

  var btn = el.querySelector('#sqRun'), statEl = el.querySelector('#sqStat'),
      progEl = el.querySelector('#sqProg'), cardsEl = el.querySelector('#sqCards'),
      emptyEl = el.querySelector('#sqEmpty');
  if (!btn || !statEl || !progEl || !cardsEl || !emptyEl) return;

  function setStat(t, warn){ statEl.textContent = t; statEl.className = warn ? 'note warn' : 'note'; }
  function setProg(f){
    progEl.style.display = (f === null) ? 'none' : 'block';
    if (f !== null && progEl.firstElementChild) progEl.firstElementChild.style.width = (f * 100).toFixed(1) + '%';
  }

  if (missing.length){
    setStat('missing data/indicator layer: ' + missing.join(', ') + ' — check script load order', true);
    btn.disabled = true;
    return;
  }

  btn.addEventListener('click', function(){ runScan(); });

  async function runScan(){
    btn.disabled = true;
    cardsEl.innerHTML = '';
    emptyEl.style.display = 'none';
    setProg(0);
    var t0 = Date.now();
    try{
      setStat('loading Binance perp universe…');
      var res = await Promise.all([binancePerpUniverse(), binanceTickers24h()]);
      var perps = res[0] || [], ticks = res[1];
      if (!perps.length || !ticks){ setStat('Binance universe unavailable (network issue?)', true); return; }
      var uni = perps.filter(function(s){ return ticks[s] && ticks[s].turnoverUsd >= MIN_TURNOVER; })
                     .sort(function(a,b){ return ticks[b].turnoverUsd - ticks[a].turnoverUsd; })
                     .slice(0, MAX_UNIVERSE);
      if (!uni.length){ setStat('no perps above $' + fmtF(MIN_TURNOVER / 1e6, 0) + 'M 24h turnover', true); return; }

      var results = [], failed = 0, started = 0;
      for (var ci = 0; ci < uni.length; ci += CHUNK){
        var chunk = uni.slice(ci, ci + CHUNK);
        await Promise.all(chunk.map(async function(sym){
          var my = ++started;
          setStat('scanning ' + my + '/' + uni.length + ' · ' + sym);
          try{
            var rr = await Promise.all([ binanceKlines(sym, '4h', KL_4H_LIMIT), binanceKlines(sym, '1d', KL_1D_LIMIT) ]);
            var rows4h = rr[0] || [], rows1d = rr[1] || [];
            if (!rows4h.length){ failed++; return; } /* empty 1d is tolerated: trend simply unknown */
            var cls = squeezeClassify(rows4h, rows1d);
            var r = null;
            if (cls.state === 'FIRED_LONG' || cls.state === 'FIRED_SHORT'){
              r = { sym: sym, kind: 'fired', dir: cls.state === 'FIRED_LONG' ? 'long' : 'short',
                    cls: cls, rows4h: rows4h, tick: ticks[sym] };
            } else if (cls.donchianBreak){
              var dcn = donchian(rows4h, DC_LEN);
              r = { sym: sym, kind: 'break', dir: cls.donchianBreak === 'LONG' ? 'long' : 'short',
                    cls: cls, rows4h: rows4h, tick: ticks[sym],
                    dcLevel: cls.donchianBreak === 'LONG' ? dcn.up[rows4h.length - 2] : dcn.lo[rows4h.length - 2] };
            } else if (cls.state === 'BUILDING'){
              var tt = ttmSqueeze(rows4h), run = 0;
              for (var k = rows4h.length - 1; k >= 0 && tt.on[k]; k--) run++;
              r = { sym: sym, kind: 'build', dir: null, cls: cls, rows4h: rows4h, tick: ticks[sym], onRun: run };
            }
            if (r) results.push(r);
          }catch(e){ failed++; }
        }));
        setProg(Math.min(1, (ci + chunk.length) / uni.length));
        if (ci + CHUNK < uni.length) await sleep(CHUNK_SLEEP_MS);
      }

      results.sort(function(a,b){
        var ra = rankOf(a), rb = rankOf(b);
        if (ra !== rb) return ra - rb;
        var ta = a.tick ? a.tick.turnoverUsd : 0, tb = b.tick ? b.tick.turnoverUsd : 0;
        return tb - ta;
      });

      var nFired = 0, nBuild = 0, nBreak = 0;
      results.forEach(function(r){
        if (r.kind === 'fired') nFired++;
        else if (r.kind === 'build') nBuild++;
        else nBreak++;
      });

      if (!results.length) emptyEl.style.display = 'block';
      else cardsEl.innerHTML = results.map(cardHTML).join('');

      var secs = ((Date.now() - t0) / 1000).toFixed(1);
      setStat('universe ' + uni.length + ' · fired ' + nFired + ' · building ' + nBuild
              + ' · breakouts ' + nBreak + ' · failed ' + failed + ' · ' + secs + 's');
    }catch(e){
      setStat('scan failed: ' + ((e && e.message) ? e.message : String(e)), true);
    }finally{
      btn.disabled = false;
      setProg(null);
    }
  }
}

/* ---------------- registration ---------------- */
var W = (typeof window !== 'undefined') ? window
      : (typeof globalThis !== 'undefined') ? globalThis : {};
W.squeezeClassify = squeezeClassify;
W.HG_tabs = W.HG_tabs || [];
W.HG_tabs.push({ id: 'squeeze', label: 'SQUEEZE', mount: mount });
})();
