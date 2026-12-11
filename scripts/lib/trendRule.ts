/**
 * 趨勢部位的規則（模擬帳戶 paper-trade.ts 與閉眼測試 blind-trend.ts 共用同一份程式，確保測的就是實際在用的規則）。
 *
 * - 站上／跌破：收盤高於 200 日均線 band 以上「連續 conf 天」才算站上，低於 band 以上連續 conf 天才算跌破，其他時候維持原狀態。
 * - 依波動調整持有比例：長期一般波動（到當天為止所有近 20 日波動的中位數）÷ 近 20 日波動，最多 100%。
 * - 斷頭抄底：在均線之下、融資維持率 < th → 接下來 hold 天照樣持有（沒有融資維持率資料的日子不會觸發）。
 * - 換手門檻：持有比例變動超過 20% 才調整。
 */
export interface TrendOpts {
  maN?: number;
  band?: number;
  conf?: number;
}

/** inTrend[i]：第 i 天收盤後是不是「站上」狀態；upRun／dnRun：連續幾天在緩衝帶之外。 */
export function trendStates(closes: number[], { maN = 200, band = 0.01, conf = 3 }: TrendOpts = {}) {
  const inTrend: boolean[] = [];
  const upRun: number[] = [];
  const dnRun: number[] = [];
  let on = false;
  let up = 0;
  let dn = 0;
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i] - (i >= maN ? closes[i - maN] : 0);
    const m = i >= maN - 1 ? sum / maN : NaN;
    const cl = closes[i];
    up = Number.isFinite(m) && cl > m * (1 + band) ? up + 1 : 0;
    dn = Number.isFinite(m) && cl < m * (1 - band) ? dn + 1 : 0;
    if (!on && up >= conf) on = true;
    else if (on && dn >= conf) on = false;
    inTrend.push(on);
    upRun.push(up);
    dnRun.push(dn);
  }
  return { inTrend, upRun, dnRun };
}

/**
 * vol20[i]：到第 i 天為止近 20 日波動（年化）；volMed[i]：第 i 天之前（不含第 i 天）所有 vol20 的中位數。
 * volMed 比 closes 多一格：volMed[n] 是最後一天之後（下一個交易日）用的中位數。
 */
export function volStats(closes: number[]) {
  const lr = closes.map((c, i) => (i ? Math.log(c / closes[i - 1]) : 0));
  const vol20 = closes.map((_, i) => {
    if (i < 20) return NaN;
    let s = 0;
    let s2 = 0;
    for (let j = i - 19; j <= i; j++) (s += lr[j]), (s2 += lr[j] ** 2);
    return Math.sqrt(Math.max(0, s2 / 20 - (s / 20) ** 2) * 252);
  });
  const volMed: number[] = [];
  const sorted: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    volMed.push(sorted.length ? sorted[Math.floor(sorted.length / 2)] : NaN);
    if (Number.isFinite(vol20[i])) {
      const k = sorted.findIndex((x) => x > vol20[i]);
      sorted.splice(k < 0 ? sorted.length : k, 0, vol20[i]);
    }
  }
  volMed.push(sorted.length ? sorted[Math.floor(sorted.length / 2)] : NaN);
  return { vol20, volMed };
}

/** bottomLeft[i]：第 i 天收盤後，抄底期還剩幾天（0＝不在抄底期）。ratioOf(i) 沒資料回傳 undefined。 */
export function bottomDays(n: number, inTrend: boolean[], ratioOf: (i: number) => number | undefined, { maN = 200, enabled = true, th = 140, hold = 20 } = {}) {
  const left: number[] = [];
  let k = 0;
  for (let i = 0; i < n; i++) {
    const below = i >= maN - 1 && !inTrend[i];
    const r = ratioOf(i);
    if (!below) k = 0;
    else if (enabled && r != null && r < th) k = hold;
    else if (k > 0) k--;
    left.push(k);
  }
  return left;
}

/** 第 i 天收盤後算出的「下一個交易日」持有比例（0～1）。 */
export function trendWeightAt(i: number, s: { inTrend: boolean[]; bottomLeft: number[]; vol20: number[]; volMed: number[] }, volTarget = true) {
  if (i < 0 || (!s.inTrend[i] && !s.bottomLeft[i])) return 0;
  if (!volTarget) return 1;
  const w = s.volMed[i + 1] / s.vol20[i];
  return Number.isFinite(w) ? Math.max(0, Math.min(1, w)) : 1;
}

/** 目前持有比例 cur、想要 want：要不要換手（全進全出一定換；部分調整要差超過 20%）。holding＝手上還有股數。 */
export function needsRebalance(want: number, cur: number, holding: boolean) {
  const full = want === 0 || cur === 0;
  return (full && want !== cur && (want === 0 ? holding : want >= 0.2)) || (!full && Math.abs(want - cur) > 0.2);
}

/** 交易成本（跟模擬帳戶一樣）：手續費 0.1425% 不打折、每筆最低 minFee；不足一張的零股價格差 odd。 */
export function costModel({ fee = 0.001425, odd = 0.005, minFee = 20 } = {}) {
  const feeOf = (amt: number) => (amt > 0 ? Math.max(minFee, amt * fee) : 0);
  const buyCost = (px: number, shares: number) => {
    const lots = Math.floor(shares / 1000) * 1000;
    const a = lots * px;
    const b = (shares - lots) * px * (1 + odd);
    return a + b + feeOf(a) + feeOf(b);
  };
  const sellValue = (px: number, shares: number, tax: number) => {
    const lots = Math.floor(shares / 1000) * 1000;
    const a = lots * px;
    const b = (shares - lots) * px * (1 - odd);
    return a + b - feeOf(a) - feeOf(b) - (a + b) * tax;
  };
  const maxShares = (px: number, budget: number) => {
    let n = Math.floor(budget / (px * (1 + fee)));
    while (n > 0 && buyCost(px, n) > budget) n -= Math.max(1, Math.ceil((buyCost(px, n) - budget) / (px * (1 + odd + fee))));
    return Math.max(0, n);
  };
  return { fee, feeOf, buyCost, sellValue, maxShares };
}
