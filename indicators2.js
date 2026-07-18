/* =========================================================================
HARDGATE — indicators2.js
Extended indicator library. Same conventions as indicators.js: classic-script
globals, function declarations, arrays aligned to input length with the latest
value at [n-1], NaN-tolerant, and never throws on short arrays (returns
NaN-filled arrays or null instead). Candle rows are {t,o,h,l,c,v}, ascending.
Depends on indicators.js (ema / atr / bollinger) being loaded first.
========================================================================= */
'use strict';

/* Simple moving average, aligned to input; NaN until index len-1 and whenever the trailing window holds a non-finite value. */
function sma(arr, len){
const out = new Array(arr.length).fill(NaN);
if (!arr || arr.length < len || len < 1) return out;
for (let i=len-1;i<arr.length;i++){
let sum=0, ok=true;
for (let k=i-len+1;k<=i;k++){ const v=arr[k]; if (!isFinite(v)){ ok=false; break; } sum+=v; }
if (ok) out[i]=sum/len;
}
return out;
}

/* Population (divide-by-N) standard deviation over the trailing len bars; NaN until len-1 or on non-finite windows. */
function stdev(arr, len){
const out = new Array(arr.length).fill(NaN);
if (!arr || arr.length < len || len < 1) return out;
for (let i=len-1;i<arr.length;i++){
let sum=0, ok=true;
for (let k=i-len+1;k<=i;k++){ const v=arr[k]; if (!isFinite(v)){ ok=false; break; } sum+=v; }
if (!ok) continue;
const m=sum/len; let sq=0;
for (let k=i-len+1;k<=i;k++) sq+=(arr[k]-m)*(arr[k]-m);
out[i]=Math.sqrt(sq/len);
}
return out;
}

/* Rolling max over the trailing len bars (current bar INCLUDED). Plain number arrays only — pass rows.map(r=>r.h) yourself. */
function highest(arr, len){
const out = new Array(arr.length).fill(NaN);
if (!arr || arr.length < len || len < 1) return out;
for (let i=len-1;i<arr.length;i++){
let m=-Infinity, ok=true;
for (let k=i-len+1;k<=i;k++){ const v=arr[k]; if (!isFinite(v)){ ok=false; break; } if (v>m) m=v; }
if (ok) out[i]=m;
}
return out;
}

/* Rolling min over the trailing len bars (current bar INCLUDED). Plain number arrays only — pass rows.map(r=>r.l) yourself. */
function lowest(arr, len){
const out = new Array(arr.length).fill(NaN);
if (!arr || arr.length < len || len < 1) return out;
for (let i=len-1;i<arr.length;i++){
let m=Infinity, ok=true;
for (let k=i-len+1;k<=i;k++){ const v=arr[k]; if (!isFinite(v)){ ok=false; break; } if (v<m) m=v; }
if (ok) out[i]=m;
}
return out;
}

/* Keltner channels: mid = ema(close,len), up/lo = mid +/- mult*atr(len); NaN until both inputs are computable. */
function keltner(rows, len, mult){
len = len||20; mult = mult||1.5;
const n = rows.length;
const mid = ema(rows.map(function(r){ return r.c; }), len);
const a = atr(rows, len);
const up = new Array(n).fill(NaN), lo = new Array(n).fill(NaN);
for (let i=0;i<n;i++){
if (isFinite(mid[i]) && isFinite(a[i])){ up[i]=mid[i]+mult*a[i]; lo[i]=mid[i]-mult*a[i]; }
}
return {mid:mid, up:up, lo:lo};
}

/* Donchian channel EXCLUDING the current bar: up[i] = max(high[i-len..i-1]), lo[i] = min(low[i-len..i-1]),
   so a close above up[i] is a measurable breakout; NaN until index len. */
function donchian(rows, len){
len = len||20;
const n = rows.length;
const up = new Array(n).fill(NaN), lo = new Array(n).fill(NaN), mid = new Array(n).fill(NaN);
for (let i=len;i<n;i++){
let h=-Infinity, l=Infinity;
for (let k=i-len;k<i;k++){ if (rows[k].h>h) h=rows[k].h; if (rows[k].l<l) l=rows[k].l; }
up[i]=h; lo[i]=l; mid[i]=(h+l)/2;
}
return {up:up, lo:lo, mid:mid};
}

/* Ichimoku lines (tenkan/kijun midpoints, senkouA=(tenkan+kijun)/2, senkouB=senkouBLen midpoint).
   Values are UNSHIFTED (no +26 displacement): senkouA/B at index i describe the cloud as of bar i. */
function ichimoku(rows, tenkanLen, kijunLen, senkouBLen){
tenkanLen = tenkanLen||9; kijunLen = kijunLen||26; senkouBLen = senkouBLen||52;
const n = rows.length;
const highs = rows.map(function(r){ return r.h; }), lows = rows.map(function(r){ return r.l; });
const hT = highest(highs, tenkanLen), lT = lowest(lows, tenkanLen);
const hK = highest(highs, kijunLen), lK = lowest(lows, kijunLen);
const hB = highest(highs, senkouBLen), lB = lowest(lows, senkouBLen);
const tenkan = new Array(n).fill(NaN), kijun = new Array(n).fill(NaN);
const senkouA = new Array(n).fill(NaN), senkouB = new Array(n).fill(NaN);
for (let i=0;i<n;i++){
if (isFinite(hT[i]) && isFinite(lT[i])) tenkan[i]=(hT[i]+lT[i])/2;
if (isFinite(hK[i]) && isFinite(lK[i])) kijun[i]=(hK[i]+lK[i])/2;
if (isFinite(hB[i]) && isFinite(lB[i])) senkouB[i]=(hB[i]+lB[i])/2;
if (isFinite(tenkan[i]) && isFinite(kijun[i])) senkouA[i]=(tenkan[i]+kijun[i])/2;
}
return {tenkan:tenkan, kijun:kijun, senkouA:senkouA, senkouB:senkouB};
}

/* Latest-bar ichimoku snapshot vs the UNSHIFTED cloud; defaults to INSIDE/'BEAR'/false when lines are not computable. */
function ichimokuState(rows){
const ic = ichimoku(rows);
const i = rows.length-1;
const c = rows[i].c, a = ic.senkouA[i], b = ic.senkouB[i];
let priceVsCloud = 'INSIDE';
if (isFinite(a) && isFinite(b)){
const top=Math.max(a,b), bot=Math.min(a,b);
if (c>top) priceVsCloud='ABOVE'; else if (c<bot) priceVsCloud='BELOW';
}
const t = ic.tenkan[i], k = ic.kijun[i];
const tkCross = (isFinite(t) && isFinite(k) && t>=k) ? 'BULL' : 'BEAR';
const cloudBull = isFinite(a) && isFinite(b) ? a>b : false;
return {priceVsCloud:priceVsCloud, tkCross:tkCross, cloudBull:cloudBull};
}

/* Least-squares slope (price units per bar) of the trailing len closes; NaN until len-1. */
function linregSlope(closes, len){
const out = new Array(closes.length).fill(NaN);
if (!closes || closes.length < len || len < 2) return out;
const sx = len*(len-1)/2, sxx = len*(len-1)*(2*len-1)/6, denom = len*sxx - sx*sx;
for (let i=len-1;i<closes.length;i++){
let sy=0, sxy=0, ok=true;
for (let k=0;k<len;k++){ const y=closes[i-len+1+k]; if (!isFinite(y)){ ok=false; break; } sy+=y; sxy+=k*y; }
if (ok) out[i]=(len*sxy - sx*sy)/denom;
}
return out;
}

/* Fitted (regression-line) value at the last bar of each trailing len window — the TTM-style momentum curve. */
function linregCurve(closes, len){
const out = new Array(closes.length).fill(NaN);
if (!closes || closes.length < len || len < 2) return out;
const sx = len*(len-1)/2, sxx = len*(len-1)*(2*len-1)/6, denom = len*sxx - sx*sx;
for (let i=len-1;i<closes.length;i++){
let sy=0, sxy=0, ok=true;
for (let k=0;k<len;k++){ const y=closes[i-len+1+k]; if (!isFinite(y)){ ok=false; break; } sy+=y; sxy+=k*y; }
if (!ok) continue;
const slope=(len*sxy - sx*sy)/denom, intercept=(sy - slope*sx)/len;
out[i]=intercept + slope*(len-1);
}
return out;
}

/* Rolling z-score (population sd); a zero-variance window maps to 0, matching volZ's flat-series convention. */
function zscoreArr(arr, len){
const out = new Array(arr.length).fill(NaN);
const m = sma(arr, len), sd = stdev(arr, len);
for (let i=0;i<arr.length;i++){
if (!isFinite(arr[i]) || !isFinite(m[i]) || !isFinite(sd[i])) continue;
out[i] = sd[i]>0 ? (arr[i]-m[i])/sd[i] : 0;
}
return out;
}

/* Scalar z-score at the latest bar; NaN when not computable. */
function zscoreLast(arr, len){
const z = zscoreArr(arr, len);
return z[z.length-1];
}

/* Pearson correlation of the last len aligned finite pairs (scans back over any NaN holes); NaN if <2 pairs or zero variance. */
function correlation(a, b, len){
const n = Math.min(a.length, b.length);
const xs=[], ys=[];
for (let i=n-1;i>=0 && xs.length<len;i--){
if (isFinite(a[i]) && isFinite(b[i])){ xs.push(a[i]); ys.push(b[i]); }
}
if (xs.length<2) return NaN;
const m = xs.length;
let mx=0, my=0;
for (let k=0;k<m;k++){ mx+=xs[k]; my+=ys[k]; }
mx/=m; my/=m;
let sxy=0, sxx=0, syy=0;
for (let k=0;k<m;k++){ const dx=xs[k]-mx, dy=ys[k]-my; sxy+=dx*dy; sxx+=dx*dx; syy+=dy*dy; }
if (sxx<=0 || syy<=0) return NaN;
return sxy/Math.sqrt(sxx*syy);
}

/* Rolling Pearson correlation over each trailing len-window (all pairs in the window must be finite); NaN until len-1. */
function rollingCorr(a, b, len){
const n = Math.min(a.length, b.length);
const out = new Array(n).fill(NaN);
if (n<len || len<2) return out;
for (let i=len-1;i<n;i++){
let mx=0, my=0, ok=true;
for (let k=i-len+1;k<=i;k++){ if (!isFinite(a[k]) || !isFinite(b[k])){ ok=false; break; } mx+=a[k]; my+=b[k]; }
if (!ok) continue;
mx/=len; my/=len;
let sxy=0, sxx=0, syy=0;
for (let k=i-len+1;k<=i;k++){ const dx=a[k]-mx, dy=b[k]-my; sxy+=dx*dy; sxx+=dx*dx; syy+=dy*dy; }
if (sxx>0 && syy>0) out[i]=sxy/Math.sqrt(sxx*syy);
}
return out;
}

/* TTM squeeze: on[i] = Bollinger bands fully inside Keltner channels; fired[i] = first off-bar after >=3 consecutive
   on-bars. APPROXIMATION: momentum = linregSlope(close,20) * 20 (projected 20-bar move), NOT TradingView's exact
   linreg-of-(close - avg(donchian-mid, sma)) value. */
function ttmSqueeze(rows, bbLen, bbMult, kcLen, kcMult){
bbLen = bbLen||20; bbMult = bbMult||2; kcLen = kcLen||20; kcMult = kcMult||1.5;
const n = rows.length;
const closes = rows.map(function(r){ return r.c; });
const bb = bollinger(closes, bbLen, bbMult);
const kc = keltner(rows, kcLen, kcMult);
const on = new Array(n).fill(false), fired = new Array(n).fill(false);
for (let i=0;i<n;i++){
on[i] = isFinite(bb.lower[i]) && isFinite(bb.upper[i]) && isFinite(kc.lo[i]) && isFinite(kc.up[i])
&& bb.lower[i]>kc.lo[i] && bb.upper[i]<kc.up[i];
}
let run = 0;
for (let i=0;i<n;i++){
if (on[i]) run++;
else { if (run>=3 && i>0) fired[i]=true; run=0; }
}
const momLen = 20;
const slopes = linregSlope(closes, momLen);
const momentum = new Array(n).fill(NaN);
for (let i=0;i<n;i++){ if (isFinite(slopes[i])) momentum[i]=slopes[i]*momLen; }
return {on:on, fired:fired, momentum:momentum};
}

/* True at i where arrA crosses ABOVE arrB (prev <=, now >); both pairs must be finite. */
function crossOver(arrA, arrB){
const n = Math.min(arrA.length, arrB.length);
const out = new Array(n).fill(false);
for (let i=1;i<n;i++){
out[i] = isFinite(arrA[i]) && isFinite(arrB[i]) && isFinite(arrA[i-1]) && isFinite(arrB[i-1])
&& arrA[i-1]<=arrB[i-1] && arrA[i]>arrB[i];
}
return out;
}

/* True at i where arrA crosses BELOW arrB (prev >=, now <); both pairs must be finite. */
function crossUnder(arrA, arrB){
const n = Math.min(arrA.length, arrB.length);
const out = new Array(n).fill(false);
for (let i=1;i<n;i++){
out[i] = isFinite(arrA[i]) && isFinite(arrB[i]) && isFinite(arrA[i-1]) && isFinite(arrB[i-1])
&& arrA[i-1]>=arrB[i-1] && arrA[i]<arrB[i];
}
return out;
}

/* True if any of the last `within` entries of a cross bool-array is true. */
function crossedRecently(crossArr, within){
const n = crossArr.length;
for (let i=Math.max(0,n-within);i<n;i++){ if (crossArr[i]) return true; }
return false;
}

/* EMA tolerant of NaN warmups: skips non-finite inputs, seeds from the SMA of the first p finite values,
   then carries forward through any later NaN holes (out[i] holds the last EMA value across a hole). */
function nanEma(arr, p){
const out = new Array(arr.length).fill(NaN);
const k = 2/(p+1);
let buf = 0, cnt = 0, e = null;
for (let i=0;i<arr.length;i++){
const v = arr[i];
if (!isFinite(v)){ if (e!==null) out[i]=e; continue; }
if (e===null){
buf += v; cnt++;
if (cnt===p){ e = buf/p; out[i]=e; }
} else {
e = v*k + e*(1-k);
out[i] = e;
}
}
return out;
}
