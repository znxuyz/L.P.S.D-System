/**
 * 閉眼測試：2000～2009（事先登記，見 docs/blind-test-2000-2009.md）。
 *
 *   BLIND_OUT=<輸出資料夾> TAIEX_2010=<data 分支的 index/TAIEX.json> node scripts/blind-trend.ts
 *
 * - 2010 年以前的加權指數這個專案從沒抓過：在 GitHub Actions 上才第一次抓（證交所 MI_5MINS_HIST，1999-01～2009-12），
 *   跑完只輸出結果，規則與通過標準在這支程式與文件提交之後就不能改（改了就要另找沒看過的期間）。
 * - 趨勢規則直接用模擬帳戶的同一份程式（lib/trendRule.ts），參數就是目前正式帳戶的預設值，不在這裡另外設定。
 * - 槓桿／0050 用加權指數合成（00631L 2014 年、0050 2003 年才上市）：
 *     含息近似：每天加 3%／252 的配息（加權指數是價格指數，不含配息；比較基準與策略都一樣加，才公平）。
 *     1 倍（0050 模擬）：每天 含息報酬 − 0.43%／252 內扣費用。
 *     2 倍（00631L 模擬）：每天 2 × 含息報酬 − 現金利率／252（期貨的資金成本）− 1%／252 內扣費用。
 *     開盤價：前一天收盤 ×（1 + 倍數 × 加權指數開盤跳空）。
 * - 斷頭抄底需要融資維持率，2010 年以前沒有資料 → 不會觸發（正式帳戶沒資料的日子也是一樣的行為）。
 * - 通過與否由程式照登記的標準判斷，直接印出來，不靠事後解讀。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rocToIso } from '../web/src/data/mopsParse.ts';
import { bottomDays, costModel, needsRebalance, trendStates, trendWeightAt, volStats } from './lib/trendRule.ts';

// ---------------------------------------------------------------- 凍結的設定（跟正式帳戶一樣，不能改）
const MA_N = 200;
const BAND = 0.01;
const CONF = 3;
const CAPITAL = 500_000; // 趨勢部位＝正式帳戶 100 萬的一半
const CASH_RATE = 0.015;
const ETF_TAX = 0.001;
const DIV = 0.03; // 含息近似：每年 3%
const FEE_1X = 0.0043;
const FEE_2X = 0.01;
const PERIODS = [
  { key: 'P1', name: '2000～2009（從沒看過）', from: '2000-01-01', to: '2009-12-31' },
  { key: 'P2', name: '2010～2019（2 倍版本 11/28 已測過不通過；1 倍版本沒算過，但可以從 2 倍的結果推想）', from: '2010-01-01', to: '2019-12-31' },
];
const cost = costModel();

const OUT = process.env.BLIND_OUT ?? 'blind-out';
mkdirSync(OUT, { recursive: true });
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36 L.P.L.C.-System';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const num = (v: unknown) => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  const n = Number(s);
  return s === '' || !Number.isFinite(n) ? NaN : n;
};
type Row = [string, number, number, number, number];

// ---------------------------------------------------------------- 資料
async function fetchOld(): Promise<{ rows: Row[]; missing: string[] }> {
  const cached = process.env.TAIEX_OLD;
  if (cached) return JSON.parse(readFileSync(cached, 'utf8'));
  const rows: Row[] = [];
  const missing: string[] = [];
  for (let y = 1999; y <= 2009; y++)
    for (let m = 1; m <= 12; m++) {
      const ym = `${y}${String(m).padStart(2, '0')}`;
      let ok = false;
      for (let t = 0; t < 4 && !ok; t++) {
        try {
          const res = await fetch(`https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_HIST?date=${ym}01&response=json`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60_000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const j = (await res.json()) as { data?: unknown[][] };
          let n = 0;
          for (const r of j.data ?? []) {
            const d = rocToIso(String(r[0]));
            const v: Row = [d ?? '', num(r[1]), num(r[2]), num(r[3]), num(r[4])];
            if (d && v.slice(1).every((x) => Number.isFinite(x) && (x as number) > 0)) rows.push(v), n++;
          }
          ok = n > 0;
          if (!ok) throw new Error('沒有資料');
        } catch (e) {
          console.log(`${ym} 第 ${t + 1} 次 ✗ ${e}`);
          await sleep(5000 * (t + 1));
        }
      }
      if (!ok) missing.push(ym);
      await sleep(2500);
    }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  writeFileSync(join(OUT, 'taiex-1999-2009.json'), JSON.stringify({ rows, missing }));
  return { rows, missing };
}

const old = await fetchOld();
const newer = (JSON.parse(readFileSync(process.env.TAIEX_2010 ?? 'TAIEX.json', 'utf8')) as Row[]).filter((r) => r[0] >= '2010-01-01' && r[0] <= '2019-12-31');
const all: Row[] = [...old.rows.filter((r) => r[0] < '2010-01-01'), ...newer];
const dates = all.map((r) => r[0]);
const opens = all.map((r) => r[1]);
const closes = all.map((r) => r[4]);
console.log(`加權指數：${all.length} 天（${dates[0]} ～ ${dates.at(-1)}），抓不到的月份：${old.missing.join('、') || '無'}`);

// ---------------------------------------------------------------- 合成 ETF
function synth(mult: number, fee: number) {
  const open: number[] = [];
  const close: number[] = [];
  let p = 20;
  for (let i = 0; i < all.length; i++) {
    if (i === 0) {
      open.push(p), close.push(p);
      continue;
    }
    const tr = closes[i] / closes[i - 1] - 1 + DIV / 252;
    const gap = opens[i] / closes[i - 1] - 1;
    open.push(p * (1 + mult * gap));
    p *= 1 + mult * tr - (mult > 1 ? ((mult - 1) * CASH_RATE) / 252 : 0) - fee / 252;
    close.push(p);
  }
  return { open, close };
}
const { volMed } = volStats(closes);
const X1 = synth(1, FEE_1X);
const X2 = synth(2, FEE_2X);

// ---------------------------------------------------------------- 策略與基準
type Result = { total: number; cagr: number; maxDD: number; trades: number; invested: number; years: Record<string, number> };
function stats(curve: Array<[string, number]>, trades: number, investedDays: number): Result {
  const v0 = curve[0][1];
  const v1 = curve.at(-1)![1];
  const yrs = (Date.parse(curve.at(-1)![0]) - Date.parse(curve[0][0])) / (365.25 * 86400_000);
  let pk = -Infinity;
  let dd = 0;
  for (const [, v] of curve) (pk = Math.max(pk, v)), (dd = Math.min(dd, v / pk - 1));
  const years: Record<string, number> = {};
  let prev = v0;
  curve.forEach(([d, v], k) => {
    const nx = curve[k + 1];
    if (nx && nx[0].slice(0, 4) === d.slice(0, 4)) return;
    years[d.slice(0, 4)] = v / prev - 1;
    prev = v;
  });
  return { total: v1 / v0 - 1, cagr: (v1 / v0) ** (1 / yrs) - 1, maxDD: dd, trades, invested: investedDays / Math.max(1, curve.length - 1), years };
}

/** 第 s 天收盤時現金 CAPITAL，從 s+1 開盤照規則交易到 e。 */
function runTrend(etf: { open: number[]; close: number[] }, s: number, e: number, band: number, conf: number) {
  const { inTrend } = trendStates(closes, { maN: MA_N, band, conf });
  const { vol20, volMed } = volStats(closes);
  const bottomLeft = bottomDays(closes.length, inTrend, () => undefined, { maN: MA_N });
  const st = { inTrend, bottomLeft, vol20, volMed };
  let cash = CAPITAL;
  let sh = 0;
  let trades = 0;
  let inv = 0;
  const curve: Array<[string, number]> = [[dates[s], CAPITAL]];
  for (let i = s + 1; i <= e; i++) {
    cash *= 1 + CASH_RATE / 252;
    const px = etf.open[i];
    const want = trendWeightAt(i - 1, st);
    const val = cash + sh * px;
    const cur = val > 0 ? (sh * px) / val : 0;
    if (needsRebalance(want, cur, sh > 0)) {
      const diff = cost.maxShares(px, want * val) - sh;
      if (diff > 0) (cash -= cost.buyCost(px, diff)), (sh += diff), trades++;
      else if (diff < 0) (cash += cost.sellValue(px, -diff, ETF_TAX)), (sh += diff), trades++;
    }
    if (sh > 0) inv++;
    curve.push([dates[i], cash + sh * etf.close[i]]);
  }
  return stats(curve, trades, inv);
}

/** 一直抱：s+1 開盤全部買進。 */
function runHold(etf: { open: number[]; close: number[] }, s: number, e: number) {
  const sh = cost.maxShares(etf.open[s + 1], CAPITAL);
  const cash = CAPITAL - cost.buyCost(etf.open[s + 1], sh);
  const curve: Array<[string, number]> = [[dates[s], CAPITAL]];
  for (let i = s + 1; i <= e; i++) curve.push([dates[i], cash + sh * etf.close[i]]);
  return stats(curve, 1, e - s);
}

const pct = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
const report: Record<string, unknown> = { generatedAt: new Date().toISOString(), commit: process.env.GITHUB_SHA ?? null, days: all.length, first: dates[0], missingMonths: old.missing };
const lines: string[] = [];
for (const P of PERIODS) {
  // 起點：均線與波動都算得出來，而且在期間內的第一天
  const s = dates.findIndex((d, i) => d >= P.from && i >= MA_N && Number.isFinite(volMed[i]));
  const e = dates.findLastIndex((d) => d <= P.to);
  if (s < 0 || e <= s + 1) {
    lines.push(`## ${P.name}\n資料不夠，無法測試。`);
    continue;
  }
  const missingIn = old.missing.filter((m) => `${m.slice(0, 4)}-${m.slice(4)}` >= dates[s].slice(0, 7) && `${m.slice(0, 4)}-${m.slice(4)}` <= P.to.slice(0, 7));
  const v1 = runTrend(X2, s, e, BAND, CONF);
  const v2 = runTrend(X1, s, e, BAND, CONF);
  const b1 = runHold(X1, s, e);
  const b2 = runHold(X2, s, e);
  // 登記的通過標準
  const pass1 = v1.cagr > b1.cagr && v1.maxDD > b2.maxDD;
  const pass2 = v2.cagr >= b1.cagr - 0.01 && v2.maxDD >= b1.maxDD + 0.1;
  const grid: Array<{ mult: number; band: number; conf: number; cagr: number; maxDD: number; trades: number }> = [];
  for (const [mult, etf] of [[2, X2], [1, X1]] as const)
    for (const band of [0, 0.01, 0.02])
      for (const conf of [1, 3, 5]) {
        const r = runTrend(etf, s, e, band, conf);
        grid.push({ mult, band, conf, cagr: r.cagr, maxDD: r.maxDD, trades: r.trades });
      }
  report[P.key] = { name: P.name, start: dates[s + 1], end: dates[e], missingMonths: missingIn, v1, v2, hold1x: b1, hold2x: b2, pass: { v1: pass1, v2: pass2 }, grid };
  const row = (n: string, r: Result) => `| ${n} | ${pct(r.total)} | ${pct(r.cagr)} | ${pct(r.maxDD)} | ${r.trades} | ${Math.round(r.invested * 100)}% |`;
  lines.push(
    `## ${P.name}：${dates[s + 1]} ～ ${dates[e]}${missingIn.length ? `（⚠️ 缺 ${missingIn.join('、')}）` : ''}`,
    '',
    '| 策略 | 總報酬 | 年化 | 最大回落 | 交易次數 | 持有天數比例 |',
    '|---|---|---|---|---|---|',
    row('V1 正式規則（2 倍）', v1),
    row('V2 同規則改 1 倍（0050）', v2),
    row('一直抱 0050（1 倍）', b1),
    row('一直抱 2 倍', b2),
    '',
    `- V1：年化贏一直抱 0050，且最大回落小於一直抱 2 倍 → **${pass1 ? '通過' : '不通過'}**`,
    `- V2：年化不輸一直抱 0050 超過 1 個百分點，且最大回落比一直抱 0050 少 10 個百分點以上 → **${pass2 ? '通過' : '不通過'}**`,
    '',
    '各年報酬（V1／V2／一直抱 0050）：',
    ...Object.keys(b1.years).map((y) => `- ${y}：${pct(v1.years[y] ?? 0)}／${pct(v2.years[y] ?? 0)}／${pct(b1.years[y])}`),
    '',
    '參數鄰近組合（只描述穩不穩，**不拿來挑參數**）：',
    '',
    '| 倍數 | 緩衝 | 確認天數 | 年化 | 最大回落 | 交易 |',
    '|---|---|---|---|---|---|',
    ...grid.map((g) => `| ${g.mult} | ${g.band * 100}% | ${g.conf} | ${pct(g.cagr)} | ${pct(g.maxDD)} | ${g.trades} |`),
    '',
  );
}
const p1 = report.P1 as { pass: { v1: boolean; v2: boolean } } | undefined;
const p2 = report.P2 as { pass: { v1: boolean; v2: boolean } } | undefined;
const v2Money = !!(p1?.pass.v2 && p2?.pass.v2);
lines.push(
  '## 依登記的規則：能不能放真錢',
  '',
  '- V1（正式規則 2 倍）：2010～2019 已經不通過 → **不放真錢**（不管 2000～2009 結果如何）。',
  `- V2（1 倍）：要 2000～2009 與 2010～2019 都通過才可以 → **${v2Money ? '可以進入小錢實戰的候選' : '不放真錢'}**。`,
  '- 營收選股：2019 年以前沒有月營收資料，無法閉眼測試 → 只能靠事前存檔的實盤紀錄。',
);
report.v2Money = v2Money;
const md = `# 閉眼測試結果（程式自動產生）\n\ncommit：${report.commit ?? '本機'}　產生時間：${report.generatedAt}\n\n${lines.join('\n')}\n`;
writeFileSync(join(OUT, 'blind-result.json'), JSON.stringify(report, null, 1));
writeFileSync(join(OUT, 'blind-result.md'), md);
console.log(md);
