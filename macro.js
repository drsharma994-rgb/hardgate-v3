/* =========================================================================
HARDGATE — macro.js
Macro context for the gold/crypto terminal. Classic script -> globals.

- DXY computed from Frankfurter (api.frankfurter.dev: ECB reference rates,
  CORS-open, no key, business days only) via the ICE DXY geometric formula.
- Gold candles with an ordered fallback chain:
    1) Binance PAXGUSDT perp klines (free, CORS-open; tracks spot ~0.5%)
    2) Twelve Data XAU/USD (global TWELVEDATA_KEY, if defined)
    3) Yahoo GC=F via the CDCX_PUBLIC_PROXIES CORS-proxy cascade
- getGoldMacro(): DXY + US10Y yield (^TNX) + silver (SI=F) -> realRateHint.

Discipline: never throw, 10s AbortController timeouts, in-memory cache
(5 min default; DXY 6h — the ECB fixes once per business day anyway).
Candle rows: {t:<unix seconds>, o,h,l,c,v} ascending, like everywhere else.
========================================================================= */
'use strict';

const FRANKFURTER_API = 'https://api.frankfurter.dev';
const __MACRO_CACHE = new Map();
const MACRO_CACHE_MS = 5*60*1000;
const DXY_CACHE_MS = 6*60*60*1000;
const __macroBucket = (typeof makeTokenBucket === 'function') ? makeTokenBucket(2, 2) : { take: function(){ return 0; } };

async function __macroFetchJson(url, timeoutMs){
  const ctrl = new AbortController();
  const timer = setTimeout(function(){ ctrl.abort(); }, timeoutMs || 10000);
  try{
    const w = __macroBucket.take();
    if (w > 0) await new Promise(function(r){ setTimeout(r, Math.min(w, 2000)); });
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  }catch(e){ return null; }
  finally{ clearTimeout(timer); }
}

function __macroCacheGet(key, ttlMs){
  const h = __MACRO_CACHE.get(key);
  return (h && (Date.now() - h.at) < (ttlMs || MACRO_CACHE_MS)) ? h.val : undefined;
}
function __macroCachePut(key, val){
  if (val !== null && val !== undefined) __MACRO_CACHE.set(key, { at: Date.now(), val: val });
  return val;
}

function fmtNum(n, dp){
  dp = (dp === undefined) ? 2 : dp;
  return (n === null || n === undefined || !isFinite(n)) ? 'n/a' : (+n).toFixed(dp);
}

/* ICE DXY: 50.14348112 × EURUSD^-0.576 × USDJPY^0.136 × GBPUSD^-0.119
   × USDCAD^0.091 × USDSEK^0.042 × USDCHF^0.036
   Frankfurter rates are USD-based (1 USD = x CCY), so EURUSD = 1/rates.EUR etc. */
function computeDXYfromRates(rates){
  try{
    if (!rates) return null;
    const need = ['EUR','JPY','GBP','CAD','SEK','CHF'];
    for (let i = 0; i < need.length; i++){ if (!(+rates[need[i]] > 0)) return null; }
    const EURUSD = 1/(+rates.EUR), USDJPY = +rates.JPY, GBPUSD = 1/(+rates.GBP);
    const USDCAD = +rates.CAD, USDSEK = +rates.SEK, USDCHF = +rates.CHF;
    const v = 50.14348112 *
      Math.pow(EURUSD, -0.576) * Math.pow(USDJPY, 0.136) * Math.pow(GBPUSD, -0.119) *
      Math.pow(USDCAD, 0.091) * Math.pow(USDSEK, 0.042) * Math.pow(USDCHF, 0.036);
    return isFinite(v) ? v : null;
  }catch(e){ return null; }
}

/* {value, date, trend20, change20Pct} — trend over ~20 business days
   (range endpoint, first vs last fix; ±0.3% band = FLAT). Cached 6h. */
async function getDXY(){
  try{
    const hit = __macroCacheGet('dxy', DXY_CACHE_MS); if (hit !== undefined) return hit;
    const SYMS = 'EUR,JPY,GBP,CAD,SEK,CHF';
    const latest = await __macroFetchJson(FRANKFURTER_API + '/v1/latest?base=USD&symbols=' + SYMS);
    if (!latest || !latest.rates || !latest.date) return null;
    const value = computeDXYfromRates(latest.rates);
    if (value === null) return null;
    let trend20 = 'FLAT', change20Pct = null;
    const toD = new Date(latest.date + 'T00:00:00Z');
    if (!isNaN(toD)){
      const fromIso = new Date(toD.getTime() - 31*86400000).toISOString().slice(0, 10); // ~21 business days
      const range = await __macroFetchJson(FRANKFURTER_API + '/v1/' + fromIso + '..' + latest.date +
                                           '?base=USD&symbols=' + SYMS);
      if (range && range.rates){
        const dates = Object.keys(range.rates).sort();
        if (dates.length >= 2){
          const first = computeDXYfromRates(range.rates[dates[0]]);
          const lastR = computeDXYfromRates(range.rates[dates[dates.length - 1]]);
          if (first !== null && lastR !== null && first > 0){
            change20Pct = (lastR/first - 1)*100;
            trend20 = change20Pct > 0.3 ? 'RISING' : (change20Pct < -0.3 ? 'FALLING' : 'FLAT');
          }
        }
      }
    }
    return __macroCachePut('dxy', { value: value, date: latest.date, trend20: trend20, change20Pct: change20Pct });
  }catch(e){ return null; }
}

/* Aggregate 1h rows into aligned 2h/4h buckets (UTC-aligned, like exchange bars) */
function resampleRows(rows, sec){
  if (!rows || !rows.length || !(sec > 0)) return rows || [];
  const buckets = new Map();
  for (let i = 0; i < rows.length; i++){
    const r = rows[i];
    const b = Math.floor(r.t/sec)*sec;
    const cur = buckets.get(b);
    if (!cur) buckets.set(b, { t: b, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v || 0 });
    else { cur.h = Math.max(cur.h, r.h); cur.l = Math.min(cur.l, r.l); cur.c = r.c; cur.v += (r.v || 0); }
  }
  return Array.from(buckets.values()).sort(function(a,b){ return a.t - b.t; });
}

/* Yahoo chart API -> rows. Response: chart.result[0].timestamp + indicators.quote[0] */
function __parseYahooChart(j){
  try{
    const r = j && j.chart && j.chart.result && j.chart.result[0];
    const ts = r && r.timestamp;
    const q = r && r.indicators && r.indicators.quote && r.indicators.quote[0];
    if (!ts || !q || !q.close) return [];
    const out = [];
    for (let i = 0; i < ts.length; i++){
      const o = q.open && q.open[i], h = q.high && q.high[i], l = q.low && q.low[i], c = q.close[i];
      if (o == null || h == null || l == null || c == null) continue;
      out.push({ t: +ts[i], o: +o, h: +h, l: +l, c: +c, v: (q.volume && q.volume[i] != null) ? +q.volume[i] : 0 });
    }
    return out.sort(function(a,b){ return a.t - b.t; });
  }catch(e){ return []; }
}

/* CDCX_PUBLIC_PROXIES entries are mapper functions u=>url (index.html);
   tolerate plain-string proxies too. No proxies defined -> try direct. */
async function __yahooViaProxies(url){
  try{
    const proxies = (typeof CDCX_PUBLIC_PROXIES !== 'undefined' && Array.isArray(CDCX_PUBLIC_PROXIES) && CDCX_PUBLIC_PROXIES.length)
      ? CDCX_PUBLIC_PROXIES : null;
    if (proxies){
      for (let i = 0; i < proxies.length; i++){
        let purl;
        try{ purl = (typeof proxies[i] === 'function') ? proxies[i](url) : proxies[i] + encodeURIComponent(url); }
        catch(e){ continue; }
        const j = await __macroFetchJson(purl);
        if (j) return j;
      }
      return null;
    }
    return await __macroFetchJson(url);
  }catch(e){ return null; }
}

const GOLD_RES_BINANCE = { '15m': '15m', '1h': '1h', '2h': '2h', '4h': '4h', '1d': '1d' };
const GOLD_RES_TD      = { '15m': '15min', '1h': '1h', '2h': '2h', '4h': '4h', '1d': '1day' };
const GOLD_RES_YAHOO   = {
  '15m': { i: '15m', r: '1mo', agg: 0 },
  '1h':  { i: '1h',  r: '3mo', agg: 0 },
  '2h':  { i: '1h',  r: '3mo', agg: 7200 },
  '4h':  { i: '1h',  r: '3mo', agg: 14400 },
  '1d':  { i: '1d',  r: '1y',  agg: 0 }
};

/* Gold candles, ordered fallback: Binance PAXGUSDT -> Twelve Data XAU/USD -> Yahoo GC=F.
   res in {'15m','1h','2h','4h','1d'}; returns {rows, source} (source null when all fail). */
async function getGoldCandles(res, count){
  try{
    res = res || '1h';
    count = Math.max(10, Math.min(5000, count || 200));
    const key = 'gold|' + res + '|' + count;
    const hit = __macroCacheGet(key); if (hit !== undefined) return hit;

    // 1) Binance PAXGUSDT perp — free intraday gold (tokenized, tracks spot within ~0.5%)
    try{
      if (typeof binanceKlines === 'function' && GOLD_RES_BINANCE[res]){
        const rows = await binanceKlines('PAXGUSDT', GOLD_RES_BINANCE[res], count);
        if (rows && rows.length) return __macroCachePut(key, { rows: rows.slice(-count), source: 'binance-paxg' });
      }
    }catch(e){}

    // 2) Twelve Data XAU/USD spot (values arrive newest-first; datetime is UTC; volume may be absent)
    try{
      if (typeof TWELVEDATA_KEY !== 'undefined' && TWELVEDATA_KEY && GOLD_RES_TD[res]){
        const url = 'https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=' + GOLD_RES_TD[res] +
                    '&outputsize=' + Math.min(count + 5, 5000) + '&apikey=' + TWELVEDATA_KEY;
        if (typeof tdThrottle === 'function') await tdThrottle();   // inline 8/min bucket lives in index.html; no-op when standalone
        if (typeof trackCall === 'function') trackCall('td');       // count the ACTUAL network call, never a cache hit
        const j = await __macroFetchJson(url);
        if (j && Array.isArray(j.values)){
          const rows = j.values.map(function(d){
            const ds = String(d.datetime || '');
            const iso = (ds.length <= 10) ? ds + 'T00:00:00Z' : ds.replace(' ', 'T') + 'Z';
            return {
              t: Math.floor(Date.parse(iso)/1000),
              o: +d.open, h: +d.high, l: +d.low, c: +d.close,
              v: (d.volume !== undefined && d.volume !== null) ? +d.volume : 0
            };
          }).filter(function(r){
            return isFinite(r.t) && isFinite(r.o) && isFinite(r.h) && isFinite(r.l) && isFinite(r.c);
          }).sort(function(a,b){ return a.t - b.t; });
          if (rows.length) return __macroCachePut(key, { rows: rows.slice(-count), source: 'twelvedata' });
        }
      }
    }catch(e){}

    // 3) Yahoo GC=F via the CORS-proxy cascade (unreliable; best effort, 2h/4h resampled from 1h)
    try{
      const ymap = GOLD_RES_YAHOO[res];
      if (ymap){
        const yurl = 'https://query1.finance.yahoo.com/v8/finance/chart/GC=F?interval=' + ymap.i + '&range=' + ymap.r;
        let rows = __parseYahooChart(await __yahooViaProxies(yurl));
        if (rows.length && ymap.agg) rows = resampleRows(rows, ymap.agg);
        if (rows.length) return __macroCachePut(key, { rows: rows.slice(-count), source: 'yahoo' });
      }
    }catch(e){}

    return { rows: [], source: null };
  }catch(e){ return { rows: [], source: null }; }
}

/* Last daily close of a Yahoo symbol, via the proxy cascade. Nullable. */
async function __yahooLastClose(symbol, range){
  try{
    const rows = __parseYahooChart(await __yahooViaProxies(
      'https://query1.finance.yahoo.com/v8/finance/chart/' + symbol + '?interval=1d&range=' + (range || '1mo')));
    return rows.length ? rows : null;
  }catch(e){ return null; }
}

/* Macro dashboard for gold. Yahoo parts individually nullable. Never throws.
   realRateHint: falling DXY + falling yields = TAILWIND for gold;
   both rising = HEADWIND; anything else (or missing data) = NEUTRAL. */
async function getGoldMacro(){
  try{
    const hit = __macroCacheGet('macro'); if (hit !== undefined) return hit;

    const dxy = await getDXY(); // {value, date, trend20, change20Pct} | null

    // US10Y: ^TNX. Legacy Yahoo served yield x10 (45.4 -> 4.54%); the current
    // v8 chart API serves the yield directly (4.543). Scale adaptively:
    // values > 20 are treated as x10, anything else is already the yield.
    let tnx = null, tnxTrend = null, tnxChange20Pct = null;
    const tnxRows = await __yahooLastClose('^TNX', '1mo');
    if (tnxRows && tnxRows.length){
      const lastC = tnxRows[tnxRows.length - 1].c;
      if (isFinite(lastC)) tnx = (lastC > 20) ? lastC/10 : lastC;
      if (tnxRows.length >= 5){
        const firstC = tnxRows[0].c; // ~20 trading days back on a 1mo pull
        if (isFinite(firstC) && firstC > 0 && isFinite(lastC)){
          tnxChange20Pct = (lastC/firstC - 1)*100; // relative move in the yield itself
          tnxTrend = tnxChange20Pct > 2 ? 'RISING' : (tnxChange20Pct < -2 ? 'FALLING' : 'FLAT');
        }
      }
    }

    let silver = null;
    const siRows = await __yahooLastClose('SI=F', '5d');
    if (siRows && siRows.length){
      const c = siRows[siRows.length - 1].c;
      if (isFinite(c)) silver = c;
    }

    let goldPx = null;
    const gcRows = await __yahooLastClose('GC=F', '5d');
    if (gcRows && gcRows.length){
      const c = gcRows[gcRows.length - 1].c;
      if (isFinite(c)) goldPx = c;
    }
    if (goldPx === null && typeof binanceKlines === 'function'){
      try{
        const paxg = await binanceKlines('PAXGUSDT', '1d', 5);
        if (paxg && paxg.length) goldPx = paxg[paxg.length - 1].c;
      }catch(e){}
    }
    const goldSilverRatio = (goldPx !== null && silver !== null && silver > 0) ? goldPx/silver : null;

    const dxyDown = !!(dxy && dxy.trend20 === 'FALLING'), dxyUp = !!(dxy && dxy.trend20 === 'RISING');
    const tnxDown = (tnxTrend === 'FALLING'), tnxUp = (tnxTrend === 'RISING');
    const realRateHint = (dxyDown && tnxDown) ? 'TAILWIND' : ((dxyUp && tnxUp) ? 'HEADWIND' : 'NEUTRAL');

    return __macroCachePut('macro', {
      dxy: dxy,
      tnx: tnx,                     // 10y yield in %, e.g. 4.31 | null
      tnxTrend: tnxTrend,           // 'RISING'|'FALLING'|'FLAT'|null
      tnxChange20Pct: tnxChange20Pct,
      silver: silver,               // USD/oz | null
      goldSilverRatio: goldSilverRatio,
      realRateHint: realRateHint
    });
  }catch(e){
    return { dxy: null, tnx: null, tnxTrend: null, tnxChange20Pct: null, silver: null, goldSilverRatio: null, realRateHint: 'NEUTRAL' };
  }
}
