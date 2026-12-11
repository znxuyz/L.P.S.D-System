/**
 * 前瞻登記簿：新策略寫好就登記、凍結，**只用登記日之後的真實行情計分**（docs/strategy-registry.md）。
 *
 *   node scripts/forward-registry.ts <資料資料夾>   → forward.json
 *
 * 為什麼：2000～2026 的大盤歷史都看過了，再用歷史「驗證」新點子很容易變成事後挑選。
 * 登記日之後的行情在登記時還不存在，不可能作弊。訊號可以用登記日以前的歷史計算（例如 200 日均線），但成績只從登記日的下一個交易日開始算。
 *
 * - 本金 10 萬（接近真的要放的金額，手續費最低 20 元、零股價差的影響才看得出來）。
 * - 隔天開盤成交，成本跟模擬帳戶一樣（lib/trendRule.ts 的 costModel）；ETF 證交稅一律 0.1%（債券 ETF 停徵也照算，保守）。
 * - 用原始價格（不還原），分割那天股數照倍數換算；除息日依前一天持有股數把配息記進現金。
 * - 現金年息 1.5%。
 * - 策略一旦登記，規則與參數不改；要改就登記成新的策略（新的登記日、從頭算）。
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectSplits } from '../web/src/domain/splits.ts';
import { bottomDays, costModel, needsRebalance, trendStates, trendWeightAt, volStats } from './lib/trendRule.ts';

const dir = process.argv[2] ?? 'data';
const read = <T>(p: string, fb: T): T => {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return fb;
  }
};
const r2 = (v: number) => Math.round(v * 100) / 100;
const r5 = (v: number) => (Number.isFinite(v) ? Math.round(v * 1e5) / 1e5 : null);

const CAPITAL = 100_000;
const CASH_RATE = 0.015;
const ETF_TAX = 0.001;
const PRO_MONTH = 650; // Claude Pro 每月約 NT$650（US$20）
const cost = costModel();

// ---------------------------------------------------------------- 資料
const taiex = read<Array<[string, number, number, number, number]>>(join(dir, 'index', 'TAIEX.json'), []);
const cal = taiex.map((r) => r[0]);
const ixClose = taiex.map((r) => r[4]);
type Bar = [number, number, number, number];
const divs = new Map<string, Map<string, number>>(); // code → 除息日 → 每股配息
const exDays = new Map<string, Set<string>>();
for (const f of readdirSync(join(dir, 'exrights')).filter((f) => /^\d{4}\.json$/.test(f)))
  for (const r of read<Array<[string, string, number, number, number, string]>>(join(dir, 'exrights', f), [])) {
    (exDays.get(r[1]) ?? exDays.set(r[1], new Set()).get(r[1])!).add(r[0]);
    if (String(r[5]).includes('息') && r[4] > 0) (divs.get(r[1]) ?? divs.set(r[1], new Map()).get(r[1])!).set(r[0], r[4]);
  }
const kc = new Map<string, { bar: Map<string, Bar>; split: Map<string, number> }>();
function k(code: string) {
  let m = kc.get(code);
  if (m) return m;
  const raw = read<Array<[string, number, number, number, number, number]>>(join(dir, 'candles', `${code}.json`), []);
  const rows = raw.map(([date, open, , , close]) => ({ date, open, close }));
  m = { bar: new Map(raw.map((r) => [r[0], [r[1], r[2], r[3], r[4]] as Bar])), split: new Map(detectSplits(rows, exDays.get(code))) };
  kc.set(code, m);
  return m;
}
/** 0050 含息（還原分割與配息）的收盤序列，對齊加權指數的交易日；沒資料的日子沿用前一天。 */
function totalReturnSeries(code: string) {
  const out: number[] = [];
  let v = NaN;
  let prev: number | null = null;
  for (const d of cal) {
    const b = k(code).bar.get(d);
    if (b) {
      if (prev != null && Number.isFinite(v)) {
        const sp = k(code).split.get(d) ?? 1;
        const dv = divs.get(code)?.get(d) ?? 0;
        v *= (b[3] * sp + dv * sp) / prev;
      } else if (!Number.isFinite(v)) v = 1;
      prev = b[3];
    }
    out.push(v);
  }
  return out;
}

// ---------------------------------------------------------------- 策略
/** 第 i 天收盤後決定「下一個交易日」的目標權重（其餘是現金）；force＝不管偏離多少都照目標調整。 */
type Plan = { w: Record<string, number>; force?: boolean; why?: string };
interface Strategy {
  id: string;
  name: string;
  registeredAt: string;
  idea: string;
  rules: string;
  plan: (i: number, cur: Record<string, number>) => Plan;
}

const tr0050 = totalReturnSeries('0050');
/** F2 狀態：0050 含息從近 252 日高點回落 20% 以上進入「加碼」，創 252 日新高回到一般。 */
const bearMode: boolean[] = [];
{
  let on = false;
  for (let i = 0; i < cal.length; i++) {
    let hi = -Infinity;
    for (let j = Math.max(0, i - 251); j <= i; j++) if (Number.isFinite(tr0050[j])) hi = Math.max(hi, tr0050[j]);
    const dd = tr0050[i] / hi - 1;
    if (!on && dd <= -0.2) on = true;
    else if (on && dd >= 0) on = false;
    bearMode.push(on);
  }
}
const ts = trendStates(ixClose);
const vs = volStats(ixClose);
const trendS = { inTrend: ts.inTrend, bottomLeft: bottomDays(cal.length, ts.inTrend, () => undefined), vol20: vs.vol20, volMed: vs.volMed };

// 測試用：FORWARD_REG 只在假資料上改登記日（正式部署不設定）
const REG = process.env.FORWARD_REG ?? '2026-12-11';
const STRATEGIES: Strategy[] = [
  {
    id: 'F0',
    name: '一直抱 0050',
    registeredAt: REG,
    idea: '比較基準：一般人最簡單的做法。其他策略要贏它才有意義。',
    rules: '第一天開盤全部買 0050，配息累積超過帳戶 0.5% 就再買進。',
    plan: () => ({ w: { '0050': 1 } }),
  },
  {
    id: 'F1',
    name: '股債 80/20',
    registeredAt: REG,
    idea: '長天期美債（00679B）在股災時常常上漲（2008、2020），用來降低回落；代價是多頭時少賺。2022 年股債一起跌是反例。',
    rules: '0050 80%、00679B 20%；每年第一個交易日、或 0050 比重偏離 80% 超過 5 個百分點時調回。',
    plan: (i, cur) => {
      const newYear = cal[i + 1] != null && cal[i + 1].slice(0, 4) !== cal[i].slice(0, 4);
      return { w: { '0050': 0.8, '00679B': 0.2 }, force: newYear || Math.abs((cur['0050'] ?? 0) - 0.8) > 0.05, why: newYear ? '年度再平衡' : '比重偏離超過 5 個百分點' };
    },
  },
  {
    id: 'F2',
    name: '熊市加碼',
    registeredAt: REG,
    idea: '平常留 20% 現金；0050 從一年高點跌 20%（一般說的「熊市」）就全部買進，等創一年新高再收回 20% 現金。賭的是大跌後會回來。',
    rules: '0050 含息從近 252 個交易日高點回落 20% 以上 → 100% 0050；含息創 252 日新高 → 回到 0050 80%＋現金 20%。',
    plan: (i, cur) => {
      const w = bearMode[i] ? 1 : 0.8;
      return { w: { '0050': w }, force: Math.abs((cur['0050'] ?? 0) - w) > 0.1, why: bearMode[i] ? '0050 從高點跌 20%，現金全部買進' : '創一年新高，收回 20% 現金' };
    },
  },
  {
    id: 'F3',
    name: '趨勢保險（1 倍）',
    registeredAt: REG,
    idea: '閉眼測試的 V2：大空頭時少賠（2000～2009 通過），盤整時落後（2010～2019 不通過）。放在這裡看之後的真實表現。',
    rules: '正式帳戶的趨勢規則（200 日均線、緩衝 1%、確認 3 天、依波動調整、變動超過 20% 才調整），持有 0050 而不是 00631L。',
    plan: (i, cur) => {
      const want = trendWeightAt(i, trendS);
      return { w: { '0050': want }, force: needsRebalance(want, cur['0050'] ?? 0, (cur['0050'] ?? 0) > 0), why: `趨勢規則持有比例 ${Math.round(want * 100)}%` };
    },
  },
];

// ---------------------------------------------------------------- 計分
function run(s: Strategy) {
  const start = cal.findIndex((d) => d > s.registeredAt);
  const trades: Array<{ date: string; code: string; side: 'buy' | 'sell'; shares: number; price: number; why: string }> = [];
  const curve: Array<[string, number]> = [];
  if (start < 1) return { ...meta(s), next: null, start: null, asOf: null, days: 0, equity: CAPITAL, ret: 0, maxDD: 0, proMonths: 0, curve, trades, holdings: {} };
  let cash = CAPITAL;
  let divCash = 0; // 還沒再投入的配息
  const sh: Record<string, number> = {};
  const last: Record<string, number> = {};
  const px = (code: string, d: string, col: 0 | 3) => k(code).bar.get(d)?.[col] ?? last[code];
  for (let i = start; i < cal.length; i++) {
    const D = cal[i];
    cash *= 1 + CASH_RATE / 252;
    // 配息（依前一天的持股）、分割
    for (const code of Object.keys(sh)) {
      const dv = (divs.get(code)?.get(D) ?? 0) * sh[code];
      cash += dv;
      divCash += dv;
      const sp = k(code).split.get(D);
      if (sp) sh[code] = Math.round(sh[code] * sp);
    }
    // 開盤：照前一天收盤後的計畫調整
    const val = cash + Object.entries(sh).reduce((t, [c, n]) => t + n * (px(c, D, 0) ?? 0), 0);
    const cur: Record<string, number> = {};
    for (const [c, n] of Object.entries(sh)) cur[c] = val > 0 ? (n * (px(c, D, 0) ?? 0)) / val : 0;
    const p = s.plan(i - 1, cur);
    const targetCash = 1 - Object.values(p.w).reduce((a, b) => a + b, 0);
    const first = i === start;
    if (targetCash >= 1) divCash = 0; // 全部現金時配息就留在現金
    const idle = targetCash < 1 && divCash / val > 0.005 && cash >= divCash;
    if (first || p.force || idle) {
      const why = first ? '登記後第一個交易日建立部位' : p.force ? (p.why ?? '調整') : '配息再投入';
      const codes = [...new Set([...Object.keys(sh), ...Object.keys(p.w)])];
      // 先賣後買
      for (const c of codes) {
        const o = px(c, D, 0);
        if (!o || !k(c).bar.get(D)) continue;
        const want = p.force || first ? Math.floor(((p.w[c] ?? 0) * val) / o) : (sh[c] ?? 0);
        const diff = want - (sh[c] ?? 0);
        if (diff < 0) {
          cash += cost.sellValue(o, -diff, ETF_TAX);
          sh[c] += diff;
          trades.push({ date: D, code: c, side: 'sell', shares: -diff, price: o, why });
        }
      }
      for (const c of codes) {
        const o = px(c, D, 0);
        if (!o || !k(c).bar.get(D) || !(p.w[c] > 0)) continue;
        const goal = p.force || first ? (p.w[c] ?? 0) * val : (sh[c] ?? 0) * o + divCash * (p.w[c] / (1 - targetCash));
        const n = Math.min(cost.maxShares(o, Math.max(0, goal - (sh[c] ?? 0) * o)), cost.maxShares(o, cash));
        if (n > 0) {
          cash -= cost.buyCost(o, n);
          sh[c] = (sh[c] ?? 0) + n;
          trades.push({ date: D, code: c, side: 'buy', shares: n, price: o, why });
        }
      }
      divCash = 0;
    }
    for (const c of Object.keys(sh)) {
      const b = k(c).bar.get(D);
      if (b) last[c] = b[3];
    }
    curve.push([D, r2(cash + Object.entries(sh).reduce((t, [c, n]) => t + n * (last[c] ?? 0), 0))]);
  }
  let pk = -Infinity;
  let dd = 0;
  for (const [, v] of curve) (pk = Math.max(pk, v)), (dd = Math.min(dd, v / pk - 1));
  const eq = curve.at(-1)?.[1] ?? CAPITAL;
  // 下一個交易日開盤的目標（用最新收盤算）
  const li = cal.length - 1;
  const curW: Record<string, number> = {};
  for (const [c, n] of Object.entries(sh)) curW[c] = eq > 0 ? (n * (last[c] ?? 0)) / eq : 0;
  const nx = s.plan(li, curW);
  return {
    next: { after: cal[li], target: nx.w, trade: !!nx.force, why: nx.force ? (nx.why ?? '調整') : '不用動作' },
    ...meta(s),
    start: curve[0]?.[0] ?? null,
    asOf: curve.at(-1)?.[0] ?? null,
    days: curve.length,
    equity: eq,
    ret: r5(eq / CAPITAL - 1),
    maxDD: r5(dd),
    // 賺到的錢夠付幾個月 Claude Pro（虧損時是負的）
    proMonths: Math.floor((eq - CAPITAL) / PRO_MONTH),
    curve,
    trades: trades.slice(-30).reverse(),
    holdings: { ...Object.fromEntries(Object.entries(sh).filter(([, n]) => n > 0)), cash: r2(cash) },
  };
}
function meta(s: Strategy) {
  return { id: s.id, name: s.name, registeredAt: s.registeredAt, idea: s.idea, rules: s.rules };
}

const results = STRATEGIES.map(run);
writeFileSync(join(dir, 'forward.json'), JSON.stringify({ generatedAt: new Date().toISOString(), capital: CAPITAL, proMonth: PRO_MONTH, strategies: results }));
for (const r of results) console.log(`前瞻登記 ${r.id} ${r.name}：${r.days} 天（${r.start ?? '—'} ～ ${r.asOf ?? '—'}），報酬 ${r.ret}、最大回落 ${r.maxDD}、可付 Pro ${r.proMonths} 個月`);
