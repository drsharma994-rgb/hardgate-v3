/* =========================================================================
HARDGATE — carry.js
Delta-neutral funding carry scanner.

LEG A (Binance USD-M perps): all-symbols /fapi/v1/premiumIndex, top 30 by
  |lastFundingRate| with >= $20M 24h turnover (join binanceTickers24h), then
  /fapi/v1/fundingRate?limit=30 per symbol -> avg 8h % -> APR = avg*3*365.
LEG B (Delta India): /v2/tickers?contract_types=perpetual_futures —
  funding_rate is ALREADY percent units per 8h interval (NO *100, same
  convention as the index.html Delta adapter). APR = rate*3*365.
Symbols matched by base asset (BTCUSD ~ BTCUSDT; strip USD/USDT suffix).
Cross-venue cards when |deltaAPR - binanceAPR| >= 25%: short the perp on the
higher-funding venue, long the perp on the lower one, collect the spread.

Classic script, IIFE. Exposes ONLY window.carrySpread (pure, for tests) and
the window.HG_tabs registration. Never throws at load time; every external
global is feature-checked; every fetch has a 12s AbortController timeout and
resolves null on failure; bulk per-symbol fetches paced in chunks of 5.
========================================================================= */
'use strict';

(function(){

  /* ============================ pure core ============================ */
  /* Both inputs are funding rates in PERCENT units per 8h interval.
     APR = rate * 3 * 365 (three 8h funding prints per day).
     Carry construction: SHORT the perp on the venue with the HIGHER rate
     (collect its funding), LONG the perp on the LOWER-rate venue — the
     spread captured per 8h is |rDelta - rBinance| regardless of signs
     (a long on a negative-funding venue also collects). Ties break to
     'delta' deterministically. Returns null on any non-finite input. */
  function carrySpread(deltaRatePct8h, binanceRatePct8h){
    if (typeof deltaRatePct8h !== 'number' || typeof binanceRatePct8h !== 'number') return null;
    if (!isFinite(deltaRatePct8h) || !isFinite(binanceRatePct8h)) return null;
    const deltaAPR = deltaRatePct8h * 3 * 365;
    const binanceAPR = binanceRatePct8h * 3 * 365;
    const spreadAPR = Math.abs(deltaAPR - binanceAPR);
    const shortVenue = (deltaAPR >= binanceAPR) ? 'delta' : 'binance';
    const longVenue = (shortVenue === 'delta') ? 'binance' : 'delta';
    return { deltaAPR: deltaAPR, binanceAPR: binanceAPR, spreadAPR: spreadAPR, shortVenue: shortVenue, longVenue: longVenue };
  }

  /* ============================ config ============================ */
  const BINANCE_FAPI = 'https://fapi.binance.com';
  const DELTA_API = 'https://api.india.delta.exchange';
  const TOP_N = 30;               // top |lastFundingRate| perps to deep-scan
  const MIN_TURNOVER_USD = 20e6;  // 24h quote-volume gate
  const SPREAD_MIN_APR = 25;      // cross-venue card threshold (% APR)
  const LIST_N = 12;              // rows in the binance-only payers table
  const HIST_LIMIT = 30;          // funding prints per symbol (~10 days of 8h)
  const CHUNK = 5, CHUNK_SLEEP_MS = 250;
  const FETCH_TIMEOUT_MS = 12000;
  const CACHE_MS = 60*1000;

  /* ================ tiny net layer (binance.js discipline) ================ */
  const __cache = new Map();
  function __cget(k){ const h = __cache.get(k); return (h && (Date.now() - h.at) < CACHE_MS) ? h.val : undefined; }
  function __cput(k, v){ if (v !== null && v !== undefined) __cache.set(k, { at: Date.now(), val: v }); return v; }

  async function __fetchJson(url){
    const ctrl = new AbortController();
    const timer = setTimeout(function(){ ctrl.abort(); }, FETCH_TIMEOUT_MS);
    try{
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return null;
      return await res.json();
    }catch(e){ return null; }
    finally{ clearTimeout(timer); }
  }
  function __sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }

  /* ============ formatters — feature-checked against index.html ============
     px/fmt/pct are consts in the inline script; resolve lazily at call time
     so load order vs this file does not matter. */
  function F(n, d){
    if (typeof fmt === 'function') return fmt(n, d);
    d = (d === undefined) ? 2 : d;
    return (n === null || n === undefined || !isFinite(n)) ? '—' : (+n).toFixed(d);
  }
  function P(n, d){ // signed percent
    if (typeof pct === 'function') return pct(n, d);
    d = (d === undefined) ? 3 : d;
    return isFinite(n) ? ((n >= 0 ? '+' : '') + (+n).toFixed(d) + '%') : '—';
  }
  function esc(s){
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function __baseOf(sym){
    return String(sym).toUpperCase().replace(/USDT$/, '').replace(/USD$/, '');
  }

  /* ============================ data legs ============================ */
  /* LEG A step 1: all-symbols premiumIndex -> map sym -> {pct8h, mark, nextFundingTime} */
  async function __binancePremiumAll(){
    const hit = __cget('premiumAll'); if (hit !== undefined) return hit;
    const j = await __fetchJson(BINANCE_FAPI + '/fapi/v1/premiumIndex');
    if (!Array.isArray(j)) return null;
    const map = {};
    for (let i = 0; i < j.length; i++){
      const d = j[i];
      if (!d || !d.symbol) continue;
      const r = +d.lastFundingRate;
      if (!isFinite(r)) continue;
      map[d.symbol] = { pct8h: r*100, mark: +d.markPrice, nextFundingTime: +d.nextFundingTime };
    }
    return __cput('premiumAll', map);
  }

  /* LEG A step 2 (per symbol): funding history -> avg8hPct over <=30 prints */
  async function __binanceFundingAvg(symbol){
    const key = 'fhist|' + symbol;
    const hit = __cget(key); if (hit !== undefined) return hit;
    const j = await __fetchJson(BINANCE_FAPI + '/fapi/v1/fundingRate?symbol=' +
                                encodeURIComponent(symbol) + '&limit=' + HIST_LIMIT);
    if (!Array.isArray(j) || !j.length) return null;
    let sum = 0, n = 0;
    for (let i = 0; i < j.length; i++){
      const r = +j[i].fundingRate;
      if (isFinite(r)){ sum += r; n++; }
    }
    if (!n) return null;
    return __cput(key, { avg8hPct: (sum/n)*100, prints: n });
  }

  /* LEG B: Delta India perp tickers -> map BASE -> {symbol, pct8h, turnoverUsd}
     funding_rate is already percent units per 8h interval — NO *100. */
  async function __deltaPerps(){
    const hit = __cget('deltaPerps'); if (hit !== undefined) return hit;
    const j = await __fetchJson(DELTA_API + '/v2/tickers?contract_types=perpetual_futures');
    if (!j || !Array.isArray(j.result)) return null;
    const map = {};
    for (let i = 0; i < j.result.length; i++){
      const t = j.result[i];
      if (!t || !t.symbol) continue;
      const fr = (t.funding_rate !== undefined && t.funding_rate !== null) ? parseFloat(t.funding_rate) : NaN;
      if (!isFinite(fr)) continue;
      map[__baseOf(t.symbol)] = {
        symbol: t.symbol,
        pct8h: fr,
        turnoverUsd: parseFloat(t.turnover_usd !== undefined && t.turnover_usd !== null ? t.turnover_usd : (t.turnover || 0))
      };
    }
    return __cput('deltaPerps', map);
  }

  /* ============================ rendering ============================ */
  function __prog(ui, f){
    if (!ui.prog) return;
    ui.prog.style.display = (f === null) ? 'none' : 'block';
    const bar = ui.prog.firstElementChild;
    if (bar && bar.style && f !== null) bar.style.width = (f*100).toFixed(1) + '%';
  }
  function __warn(ui, msg){
    if (!ui.warn) return;
    ui.warn.textContent = msg;
    ui.warn.style.display = 'block';
  }
  function __showEmpty(ui, msg){
    if (!ui.empty) return;
    ui.empty.textContent = msg;
    ui.empty.style.display = 'block';
  }

  function __renderCards(ui, cards){
    if (!cards.length){
      ui.cards.innerHTML = '';
      __showEmpty(ui, 'no cross-venue funding spreads ≥ ' + SPREAD_MIN_APR + '% APR right now — binance-only payers below.');
      return;
    }
    ui.empty.style.display = 'none';
    ui.cards.innerHTML = cards.map(function(c){
      const hi = c.sp.shortVenue, lo = c.sp.longVenue;
      const hiSym = (hi === 'delta') ? c.del.symbol : c.bin.symbol;
      const loSym = (lo === 'delta') ? c.del.symbol : c.bin.symbol;
      const spreadPer8hPct = c.sp.spreadAPR / 1095;              // % per funding print
      const feeRt = 0.2;                                          // ~0.05%/side/entry × 4 fills
      const printsToCover = (spreadPer8hPct > 0) ? feeRt/spreadPer8hPct : NaN;
      const mini = [
        ['spread APR', '~' + F(c.sp.spreadAPR, 1) + '%'],
        ['delta APR (current)', F(c.sp.deltaAPR, 1) + '%'],
        ['binance APR (avg ' + c.bin.prints + 'F)', F(c.sp.binanceAPR, 1) + '%'],
        ['delta 8h now', P(c.del.pct8h, 4)],
        ['binance 8h now', P(c.bin.cur8hPct, 4)],
        ['binance avg 8h', P(c.bin.avg8hPct, 4)]
      ];
      const gates = ['spread ≥ ' + SPREAD_MIN_APR + '% APR', 'delta-neutral', '8h × 3 × 365'];
      const plan = 'SHORT perp on <b>' + hi.toUpperCase() + '</b> (' + esc(hiSym) + ') + LONG perp on <b>' +
        lo.toUpperCase() + '</b> (' + esc(loSym) + ') · collect ~<b>' + F(c.sp.spreadAPR, 1) +
        '% APR</b> spread, equal notional on both legs. ' +
        'Risks: <b>basis risk</b> — the two venues’ marks can drift apart · <b>fees ~0.05%/side/entry</b> ' +
        '(≈0.2% round trip both legs' + (isFinite(printsToCover) ? ', ~' + F(printsToCover, 1) + ' funding prints to cover' : '') + ') · ' +
        '<b>funding flips</b> — either leg’s rate can change or invert at the next 8h print, re-check before every settlement · ' +
        '<b>venue counterparty risk</b> — the delta leg sits on Delta India. Not a signal — size and margin both legs yourself.';
      return '<div class="card long">'
        + '<div class="chead"><span class="sym">' + esc(c.base) + '</span><span class="dir">CARRY · DELTA-NEUTRAL</span></div>'
        + '<div class="mini">' + mini.map(function(kv){ return '<span class="k">' + kv[0] + '</span><span>' + kv[1] + '</span>'; }).join('') + '</div>'
        + '<div class="gates">' + gates.map(function(g){ return '<span class="gpip ok">' + g + '</span>'; }).join('') + '</div>'
        + '<div class="plan">' + plan + '</div>'
        + '</div>';
    }).join('');
  }

  function __renderTable(ui, list){
    if (!list.length){
      ui.tableWrap.innerHTML = '<div class="empty">no binance funding payers found.</div>';
      return;
    }
    let h = '<div class="note" style="margin:2px 0 6px"><b>BINANCE-ONLY</b> · top |APR| payers — positive funding means longs pay shorts: ' +
            'collect by <b>shorting perp (delta-neutral: long spot)</b>; negative funding: collect by longing perp + short spot.</div>';
    h += '<table><thead><tr><th>SYMBOL</th><th>8h %</th><th>APR</th><th>AVG APR · ' + HIST_LIMIT + 'F</th><th>RETAIL LONG</th></tr></thead><tbody>';
    for (let i = 0; i < list.length; i++){
      const r = list[i];
      const apr = r.cur8hPct * 3 * 365;
      const avgApr = (r.avg8hPct !== null) ? r.avg8hPct * 3 * 365 : null;
      h += '<tr><td>' + esc(r.symbol) + '</td>'
        + '<td class="' + (r.cur8hPct >= 0 ? 'pos' : 'neg') + '">' + P(r.cur8hPct, 4) + '</td>'
        + '<td>' + F(apr, 1) + '%</td>'
        + '<td>' + (avgApr === null ? 'n/a' : F(avgApr, 1) + '%') + '</td>'
        + '<td>' + (r.retailLongPct === null ? 'n/a' : F(r.retailLongPct, 1) + '%') + '</td></tr>';
    }
    h += '</tbody></table>';
    h += '<div class="note" style="margin-top:6px">APR = 8h rate × 3 × 365 · AVG = mean of the last ' + HIST_LIMIT +
         ' funding prints (≈10 days of 8h intervals) · retail long = binance global long/short account ratio, latest print.</div>';
    ui.tableWrap.innerHTML = h;
  }

  /* ============================ the scan ============================ */
  async function runCarryScan(ui){
    ui.btn.disabled = true;
    ui.warn.style.display = 'none'; ui.warn.textContent = '';
    ui.empty.style.display = 'none';
    ui.cards.innerHTML = ''; ui.tableWrap.innerHTML = '';
    ui.prog.style.display = 'block'; __prog(ui, 0);
    const setStat = function(s){ ui.stat.textContent = s; };
    let failures = 0;
    const warnMsgs = [];
    try{
      if (typeof fetch !== 'function' || typeof AbortController !== 'function'){
        __warn(ui, 'fetch/AbortController unavailable in this browser — carry scan cannot run.');
        setStat('aborted — no fetch layer');
        return;
      }

      /* ---- LEG A: binance universe ---- */
      setStat('LEG A · binance premiumIndex (all symbols)…');
      __prog(ui, 0.05);
      const prem = await __binancePremiumAll();
      if (!prem){
        __warn(ui, 'binance premiumIndex fetch failed — check network/CORS.');
        setStat('failed at binance premiumIndex');
        return;
      }

      let tickMap = null;
      if (typeof binanceTickers24h === 'function'){
        try{ tickMap = await binanceTickers24h(); }catch(e){ tickMap = null; }
        if (!tickMap) warnMsgs.push('binanceTickers24h returned nothing — $20M turnover gate skipped');
      } else {
        warnMsgs.push('binanceTickers24h global missing — $20M turnover gate skipped');
      }

      let uni = Object.keys(prem).filter(function(s){ return s.endsWith('USDT'); });
      if (tickMap){
        uni = uni.filter(function(s){
          const t = tickMap[s];
          return t && isFinite(t.turnoverUsd) && t.turnoverUsd >= MIN_TURNOVER_USD;
        });
      }
      uni.sort(function(a, b){ return Math.abs(prem[b].pct8h) - Math.abs(prem[a].pct8h); });
      const top = uni.slice(0, TOP_N);
      if (!top.length){
        setStat('no binance perps to scan');
        __showEmpty(ui, 'no binance USDT perps pass the $20M turnover gate right now.');
        __renderTable(ui, []);
        return;
      }

      /* ---- LEG A: per-symbol funding history + retail ratio, chunked ---- */
      const rows = [];
      for (let ci = 0; ci < top.length; ci += CHUNK){
        const chunk = top.slice(ci, ci + CHUNK);
        await Promise.all(chunk.map(async function(sym){
          try{
            const hist = await __binanceFundingAvg(sym);
            let retail = null;
            if (typeof binanceLongShort === 'function'){
              try{
                const ls = await binanceLongShort(sym, '1h', 1);
                if (ls && ls.latest && isFinite(ls.latest.longPct)) retail = ls.latest.longPct;
              }catch(e){}
            }
            rows.push({
              symbol: sym, base: __baseOf(sym),
              cur8hPct: prem[sym].pct8h,
              avg8hPct: hist ? hist.avg8hPct : null,
              prints: hist ? hist.prints : 0,
              retailLongPct: retail
            });
            if (!hist) failures++;
          }catch(e){ failures++; }
        }));
        const done = Math.min(ci + CHUNK, top.length);
        setStat('LEG A · funding history ' + done + '/' + top.length + '…');
        __prog(ui, 0.05 + 0.65*(done/top.length));
        if (ci + CHUNK < top.length) await __sleep(CHUNK_SLEEP_MS);
      }

      /* ---- LEG B: delta india ---- */
      setStat('LEG B · delta india perp tickers…');
      const delta = await __deltaPerps();
      if (!delta) warnMsgs.push('delta india tickers fetch failed — cross-venue spreads unavailable (binance-only list below)');
      __prog(ui, 0.85);

      /* ---- match by base asset + spread cards ---- */
      const cards = [];
      let matched = 0;
      if (delta){
        for (let i = 0; i < rows.length; i++){
          const r = rows[i];
          const d = delta[r.base];
          if (!d || r.avg8hPct === null) continue;
          matched++;
          const sp = carrySpread(d.pct8h, r.avg8hPct);
          if (!sp || sp.spreadAPR < SPREAD_MIN_APR) continue;
          cards.push({ base: r.base, bin: r, del: d, sp: sp });
        }
        cards.sort(function(a, b){ return b.sp.spreadAPR - a.sp.spreadAPR; });
      }
      __renderCards(ui, cards);

      /* ---- binance-only payers table ---- */
      const list = rows.slice()
        .sort(function(a, b){ return Math.abs(b.cur8hPct*3*365) - Math.abs(a.cur8hPct*3*365); })
        .slice(0, LIST_N);
      __renderTable(ui, list);

      __prog(ui, 1);
      const parts = ['done — ' + rows.length + ' binance perps deep-scanned'];
      parts.push(delta ? (Object.keys(delta).length + ' delta perps · ' + matched + ' matched') : 'delta leg failed');
      parts.push(cards.length + ' spreads ≥ ' + SPREAD_MIN_APR + '% APR');
      if (failures) parts.push(failures + ' per-symbol history failures (avg n/a)');
      setStat(parts.join(' · '));
      if (warnMsgs.length) __warn(ui, warnMsgs.join(' · '));
    }catch(e){
      __warn(ui, 'carry scan error: ' + (e && e.message ? e.message : e));
      setStat('carry scan failed');
    }finally{
      __prog(ui, null);
      ui.btn.disabled = false;
    }
  }

  /* ============================ mount ============================ */
  function mountCarry(el){
    if (!el) return;
    el.innerHTML =
      '<div class="panel">'
      + '<h2>Carry — funding arbitrage <span>delta-neutral · binance vs delta india · 8h funding × 3 × 365</span></h2>'
      + '<div class="note" style="margin-bottom:10px">LEG A — Binance: all-symbols premiumIndex, top ' + TOP_N +
        ' by |lastFundingRate| with ≥ $20M 24h turnover, plus the last ' + HIST_LIMIT +
        ' funding prints per symbol for an average rate. LEG B — Delta India perp tickers (funding_rate is already percent per 8h interval). ' +
        'Matched by base asset (BTCUSD ~ BTCUSDT). Cross-venue cards need |APR spread| ≥ ' + SPREAD_MIN_APR +
        '%. Carry is not free money — funding flips, bases drift, fees eat thin spreads. Every number is shown so you can verify; none of it is a signal.</div>'
      + '<div class="note" id="carryStat">idle — press RUN.</div>'
      + '<div class="row" style="margin-top:8px"><button class="btn" id="carryRun">RUN CARRY SCAN</button></div>'
      + '<div class="prog" id="carryProg"><i></i></div>'
      + '<div class="note warn" id="carryWarn" style="display:none;margin-top:8px"></div>'
      + '<div class="cards" id="carryCards" style="margin-top:12px"></div>'
      + '<div class="empty" id="carryEmpty" style="display:none"></div>'
      + '<hr class="sep">'
      + '<div id="carryTableWrap"></div>'
      + '</div>';
    const ui = {
      btn: el.querySelector('#carryRun'),
      stat: el.querySelector('#carryStat'),
      prog: el.querySelector('#carryProg'),
      warn: el.querySelector('#carryWarn'),
      cards: el.querySelector('#carryCards'),
      empty: el.querySelector('#carryEmpty'),
      tableWrap: el.querySelector('#carryTableWrap')
    };
    if (!ui.btn || !ui.stat || !ui.prog || !ui.warn || !ui.cards || !ui.empty || !ui.tableWrap) return;

    const missing = [];
    if (typeof fetch !== 'function') missing.push('fetch');
    if (typeof AbortController !== 'function') missing.push('AbortController');
    if (typeof binanceTickers24h !== 'function') missing.push('binanceTickers24h');
    if (missing.length){
      ui.warn.textContent = 'missing globals: ' + missing.join(', ') +
        ' — the scan degrades honestly where it can (' + missing.join(', ') + ').';
      ui.warn.style.display = 'block';
    }
    if (typeof fetch !== 'function' || typeof AbortController !== 'function'){
      ui.btn.disabled = true; // hard dependency — nothing the scan can do
      return;
    }
    ui.btn.addEventListener('click', function(){ return runCarryScan(ui); });
  }

  /* ============================ exports ============================ */
  if (typeof window !== 'undefined'){
    window.carrySpread = carrySpread;
    window.HG_tabs = window.HG_tabs || [];
    window.HG_tabs.push({ id: 'carry', label: 'CARRY', mount: mountCarry });
  }

})();
