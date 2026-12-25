/**
 * 回補歷史資料（GitHub Actions 執行），讓網站一開始就不用等資料慢慢累積：
 *
 *   node scripts/history.ts <資料資料夾>
 *
 * - 5 年本益比區間：證交所 BWIBBU_d、櫃買本益比查詢（某一天全市場），每月取月底一天，共 60 個月。
 *   存在 pe/<年-月>.json，過去的月份只抓一次；輸出 pe5y.json：{ 代號: [最低, 25%, 中位數, 75%, 最高] }。
 * - 每日本益比、殖利率、淨值比：同上的來源，START（預設 2020-01-01）以後每天一份，存在 ratios/<日期>.json。
 * - 除權息明細：證交所 TWT49U、櫃買除權息結果，START 以後每年一份 exrights/<年>.json（回測還原股價用）。
 * - 加權指數日 K：證交所 MI_5MINS_HIST（每月一次請求），index/TAIEX.json（回測比較基準）。
 * - 重大訊息：公開資訊觀測站「歷史重大訊息」（某一天全市場），START 以後全部回補，主旨全文存在 events/<日期>.json。
 * - 千張大戶 4 週前的持股比率：集保「股權分散表查詢」（可查過去一年，但一次一檔）。
 *   先補「最新一週往前 4 週」那一週（chips.ts 算 4 週變化用），再由新到舊補其他週，存進 tdcc/<日期>.json。
 *   集保只保留一年，所以最早只能補到一年前；每次最多查 TDCC_MAX 筆，每秒一次。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyEvent, parseMopsRows, rocToIso } from '../web/src/data/mopsParse.ts';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36 L.P.L.C.-System';
const PE_MONTHS = Number(process.env.PE_MONTHS ?? 60);
const PE_MIN_SAMPLES = 24;
const TDCC_MAX = Number(process.env.TDCC_MAX ?? 500);
/** 每日資料從這一天開始全部回補保留。 */
const START = process.env.ARCHIVE_START ?? '2020-01-01';
const EVENT_MAX = Number(process.env.EVENT_MAX ?? 25);
const RATIO_MAX = Number(process.env.RATIO_MAX ?? 60);
/** 這次執行的截止時間（毫秒）；到了就不再發新請求，已抓到的照常存檔。 */
const DEADLINE = Number(process.env.DEADLINE ?? Infinity);
const timeUp = () => Date.now() > DEADLINE;
/** 這次要跑哪些部分（逗號分隔）；預設全部。讓不同網站的部分可以分開平行執行。 */
const PARTS = new Set((process.env.HISTORY_PARTS ?? 'pe,ratios,div,index,events,tdcc').split(','));


const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const num = (v: unknown) => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  const n = Number(s);
  return s === '' || !Number.isFinite(n) ? NaN : n;
};
const wanted = (code: string) => /^\d{4}$/.test(code);
/** 除權息：個股之外也要 ETF（00 開頭，例如 00878、00679B），ETF 的收益分配和模擬盤配息都會用到。 */
const exWanted = (code: string) => /^\d{4}$/.test(code) || /^00\d{2,4}[A-Z]?$/.test(code);

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

async function getJson(url: string): Promise<any> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      last = e;
      await sleep(4000 * (i + 1));
    }
  }
  throw new Error(`${url} → ${last}`);
}

// ------------------------------------------------------------ 5 年本益比

type Ratio = [number | null, number | null, number | null];

/** 某一天全市場的 [本益比, 殖利率, 股價淨值比]；null = 那天沒開盤。 */
async function ratiosOn(date: string): Promise<Record<string, Ratio> | null> {
  const out: Record<string, Ratio> = {};
  const v = (x: unknown) => (num(x) > 0 ? num(x) : null);
  const tw = await getJson(`https://www.twse.com.tw/rwd/zh/afterTrading/BWIBBU_d?date=${date.replace(/-/g, '')}&selectType=ALL&response=json`);
  if (tw?.stat !== 'OK' || !Array.isArray(tw.data) || !tw.data.length) return null;
  const f = (name: string) => tw.fields.indexOf(name);
  for (const r of tw.data) {
    const code = String(r[f('證券代號')]).trim();
    if (wanted(code)) out[code] = [v(r[f('本益比')]), num(r[f('殖利率(%)')]) >= 0 ? num(r[f('殖利率(%)')]) : null, v(r[f('股價淨值比')])];
  }
  await sleep(2500);
  const tp = await getJson(`https://www.tpex.org.tw/www/zh-tw/afterTrading/peQryDate?date=${encodeURIComponent(date.replace(/-/g, '/'))}&response=json`);
  const table = (tp?.tables ?? []).find((t: any) => Array.isArray(t.fields) && t.fields.includes('股票代號'));
  if (table) {
    const g = (name: string) => table.fields.indexOf(name);
    for (const r of table.data) {
      const code = String(r[g('股票代號')]).trim();
      if (wanted(code)) out[code] = [v(r[g('本益比')]), num(r[g('殖利率(%)')]) >= 0 ? num(r[g('殖利率(%)')]) : null, v(r[g('股價淨值比')])];
    }
  }
  return out;
}

/** 某一天全市場本益比（只取有獲利的）。 */
async function peOn(date: string): Promise<Record<string, number> | null> {
  const r = await ratiosOn(date);
  if (!r) return null;
  return Object.fromEntries(Object.entries(r).flatMap(([code, [pe]]) => (pe ? [[code, pe]] : [])));
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** 每個月最後一個有開盤的日子（往前找最多 12 天，避開農曆年長假）。 */
async function monthEnd(year: number, month: number): Promise<Record<string, number> | null> {
  const d = new Date(Date.UTC(year, month, 0));
  for (let i = 0; i < 12; i++, d.setUTCDate(d.getUTCDate() - 1)) {
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const r = await peOn(iso(d));
    await sleep(2500);
    if (r && Object.keys(r).length > 500) return r;
  }
  return null;
}

export function quantiles(values: number[]): [number, number, number, number, number] {
  const s = [...values].sort((a, b) => a - b);
  const q = (p: number) => {
    const i = (s.length - 1) * p;
    const lo = Math.floor(i);
    return s[lo] + (s[Math.ceil(i)] - s[lo]) * (i - lo);
  };
  const r = (v: number) => Math.round(v * 100) / 100;
  return [r(s[0]), r(q(0.25)), r(q(0.5)), r(q(0.75)), r(s[s.length - 1])];
}

async function peHistory(dir: string): Promise<void> {
  const peDir = join(dir, 'pe');
  mkdirSync(peDir, { recursive: true });
  const now = new Date(Date.now() + 8 * 3600_000);
  let fetched = 0;
  // 由近到遠：從上個月開始（這個月還沒結束）
  for (let k = 1; k <= PE_MONTHS; k++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const path = join(peDir, `${key}.json`);
    if (existsSync(path)) continue;
    try {
      const r = await monthEnd(d.getUTCFullYear(), d.getUTCMonth() + 1);
      if (r) {
        writeFileSync(path, JSON.stringify(r));
        fetched++;
        console.log(`本益比 ${key}：${Object.keys(r).length} 檔`);
      } else console.log(`本益比 ${key}：沒有資料`);
    } catch (e) {
      console.log(`本益比 ${key} ✗ ${e}`);
    }
  }
  const months = readdirSync(peDir).filter((f) => f.endsWith('.json')).sort().slice(-PE_MONTHS);
  const byCode = new Map<string, number[]>();
  for (const f of months) for (const [code, pe] of Object.entries(readJson<Record<string, number>>(join(peDir, f), {}))) byCode.set(code, [...(byCode.get(code) ?? []), pe]);
  const out: Record<string, [number, number, number, number, number]> = {};
  for (const [code, list] of byCode) if (list.length >= PE_MIN_SAMPLES) out[code] = quantiles(list);
  writeFileSync(
    join(dir, 'pe5y.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), from: months[0]?.slice(0, 7), to: months.at(-1)?.slice(0, 7), months: months.length, stocks: out }),
  );
  console.log(`本益比區間：這次抓 ${fetched} 個月，共 ${months.length} 個月、${Object.keys(out).length} 檔`);
}

// ------------------------------------------------------------ 集保 4 週前

interface TdccSession {
  token: string;
  cookie: string;
  dates: string[];
}

async function tdccSession(): Promise<TdccSession> {
  const res = await fetch('https://www.tdcc.com.tw/portal/zh/smWeb/qryStock', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60_000) });
  const html = await res.text();
  const token = html.match(/name="SYNCHRONIZER_TOKEN"[^>]*value="([^"]+)"/)?.[1];
  if (!token) throw new Error('集保：拿不到查詢表單');
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  const dates = [...html.matchAll(/<option value="(\d{8})"/g)].map((m) => m[1]);
  return { token, cookie, dates };
}

/** 查一檔股票某一週「1,000,001 股以上」的持股比率。 */
async function tdccBig(s: TdccSession, code: string, date: string): Promise<number | null> {
  const body = new URLSearchParams({ SYNCHRONIZER_TOKEN: s.token, SYNCHRONIZER_URI: '/portal/zh/smWeb/qryStock', method: 'submit', firDate: s.dates[0], scaDate: date, sqlMethod: 'StockNo', stockNo: code, stockName: '' });
  const res = await fetch('https://www.tdcc.com.tw/portal/zh/smWeb/qryStock', {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: s.cookie },
    body: body.toString(),
    signal: AbortSignal.timeout(60_000),
  });
  const html = await res.text();
  // 表單 token 會換新的，下一次查詢要用新的
  s.token = html.match(/name="SYNCHRONIZER_TOKEN"[^>]*value="([^"]+)"/)?.[1] ?? s.token;
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const m = text.match(/15 1,000,001以上 [\d,]+ [\d,]+ ([\d.]+)/);
  return m ? Number(m[1]) : null;
}

async function tdccHistory(dir: string): Promise<void> {
  const tdccDir = join(dir, 'tdcc');
  mkdirSync(tdccDir, { recursive: true });
  const weeks = readdirSync(tdccDir).filter((f) => f.endsWith('.json')).sort();
  if (!weeks.length) return console.log('集保：還沒有最新一週的資料，先跳過');
  const latest = weeks.at(-1)!.slice(0, 10);
  const codes = Object.keys(readJson<Record<string, number>>(join(tdccDir, weeks.at(-1)!), {})).filter(wanted);
  let s: TdccSession;
  try {
    s = await tdccSession();
  } catch (e) {
    return console.log(`集保 ✗ ${e}`);
  }
  // 先補 4 週前（算 4 週變化要用），再由新到舊補其他週；集保只提供近一年
  const all = s.dates.map((d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`).filter((d) => d < latest && d >= START);
  if (!all.length) return console.log('集保：查詢日期不足');
  const targets = [all[3], ...all.filter((_, i) => i !== 3)].filter(Boolean);
  let budget = TDCC_MAX;
  let ok = 0;
  let empty = 0;
  // 連續失敗（例外或查不到）太多次代表可能被擋，停下來；個別股票該週沒有資料（例如已下市）則記下來，下次跳過
  let streak = 0;
  const missingPath = join(dir, 'tdcc-missing.json');
  const missing = readJson<Record<string, string[]>>(missingPath, {});
  for (const target of targets) {
    if (budget <= 0 || streak > 50 || timeUp()) break;
    const path = join(tdccDir, `${target}.json`);
    const have = readJson<Record<string, number>>(path, {});
    const skip = new Set(missing[target] ?? []);
    const todo = codes.filter((c) => have[c] === undefined && !skip.has(c));
    if (!todo.length) continue;
    console.log(`集保 ${target}：已有 ${Object.keys(have).length} 檔，還缺 ${todo.length} 檔`);
    for (const code of todo.slice(0, budget)) {
      if (timeUp() || streak > 50) break;
      budget--;
      try {
        const v = await tdccBig(s, code, target.replace(/-/g, ''));
        if (v !== null) {
          have[code] = v;
          ok++;
          streak = 0;
        } else {
          (missing[target] ??= []).push(code);
          empty++;
          streak++;
        }
      } catch (e) {
        console.log(`集保 ${code} ✗ ${e}`);
        streak++;
        s = await tdccSession().catch(() => s);
      }
      if ((ok + empty) % 100 === 0) {
        writeFileSync(path, JSON.stringify(have));
        writeFileSync(missingPath, JSON.stringify(missing));
      }
      await sleep(1000);
    }
    writeFileSync(path, JSON.stringify(have));
    writeFileSync(missingPath, JSON.stringify(missing));
  }
  if (streak > 50) console.log('集保：連續 50 次查不到，可能被擋，先停止');
  console.log(`集保：這次補 ${ok} 筆，${empty} 筆該週沒有資料（已記下，下次跳過）`);
}

// ------------------------------------------------------------ 歷史重大訊息

/** 某一天全市場的重大訊息（含前一日 17:30 以後）。 */
async function eventsOn(date: string): Promise<Array<Record<string, string>>> {
  const [y, m, d] = date.split('-');
  const body = new URLSearchParams({ encodeURIComponent: '1', step: '0', firstin: 'true', off: '1', TYPEK: 'all', year: String(Number(y) - 1911), month: m, day: d, queryName: 'co_id', inpuType: 'co_id' });
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch('https://mopsov.twse.com.tw/mops/web/ajax_t05st02', {
        method: 'POST',
        headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(120_000),
      });
      const html = await res.text();
      if (html.includes('查無需求資料')) return [];
      if (html.includes('FOR SECURITY REASONS') || html.includes('查詢過於頻繁')) throw new Error('被擋下');
      return parseMopsRows(html);
    } catch (e) {
      last = e;
      await sleep(8000 * (i + 1));
    }
  }
  throw new Error(`重大訊息 ${date} → ${last}`);
}

async function eventHistory(dir: string): Promise<void> {
  const evDir = join(dir, 'events');
  mkdirSync(evDir, { recursive: true });
  const donePath = join(dir, 'events-backfill.json');
  const done = new Set(readJson<string[]>(donePath, []));
  const todo = weekdaysSince(START).filter((d) => !done.has(d));
  console.log(`重大訊息：還缺 ${todo.length} 天，這次最多 ${EVENT_MAX} 天`);
  for (const date of todo.slice(0, EVENT_MAX)) {
    if (timeUp()) break;
    try {
      const rows = await eventsOn(date);
      let n = 0;
      const byDate = new Map<string, Array<[string, string, string]>>();
      for (const r of rows) {
        const code = String(r['公司代號'] ?? '').trim();
        const subject = String(r['主旨'] ?? '').replace(/\s+/g, ' ').trim();
        const day = rocToIso(String(r['發言日期'] ?? ''));
        if (!wanted(code) || !day || !subject) continue;
        // 所有重大訊息都存（主旨全文），分類規則之後改了也能重新判斷
        const type = classifyEvent(subject) ?? '';
        if (!byDate.has(day)) byDate.set(day, []);
        byDate.get(day)!.push([code, type, subject]);
        if (type) n++;
      }
      for (const [day, list] of byDate) {
        const path = join(evDir, `${day}.json`);
        const prev = readJson<Array<[string, string, string]>>(path, []);
        const seen = new Set(prev.map((e) => e.join('|')));
        writeFileSync(path, JSON.stringify([...prev, ...list.filter((e) => !seen.has(e.join('|')))]));
      }
      done.add(date);
      console.log(`重大訊息 ${date}：${rows.length} 則，特殊事件 ${n} 則`);
    } catch (e) {
      console.log(`${e}`);
    }
    await sleep(5000);
  }
  writeFileSync(donePath, JSON.stringify([...done].sort()));
}

/** START 以後到昨天的平日，由新到舊。 */
function weekdaysSince(start: string): string[] {
  const out: string[] = [];
  const now = new Date(Date.now() + 8 * 3600_000);
  for (let d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1)); iso(d) >= start; d.setUTCDate(d.getUTCDate() - 1)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(iso(d));
  }
  return out;
}

// ------------------------------------------------------------ 每日本益比、殖利率、淨值比

async function ratioHistory(dir: string): Promise<void> {
  const rDir = join(dir, 'ratios');
  mkdirSync(rDir, { recursive: true });
  const holidays = new Set(readJson<{ holidays?: string[] }>(join(dir, 'candles-meta.json'), {}).holidays ?? []);
  const emptyPath = join(dir, 'ratios-empty.json');
  const empty = new Set(readJson<string[]>(emptyPath, []));
  const todo = weekdaysSince(START).filter((d) => !holidays.has(d) && !empty.has(d) && !existsSync(join(rDir, `${d}.json`)));
  console.log(`每日本益比：還缺 ${todo.length} 天，這次最多 ${RATIO_MAX} 天`);
  let n = 0;
  for (const date of todo.slice(0, RATIO_MAX)) {
    if (timeUp()) break;
    try {
      const r = await ratiosOn(date);
      if (r && Object.keys(r).length > 500) {
        writeFileSync(join(rDir, `${date}.json`), JSON.stringify(r));
        n++;
      } else if (!r) empty.add(date);
    } catch (e) {
      console.log(`每日本益比 ${date} ✗ ${e}`);
    }
    await sleep(2500);
  }
  writeFileSync(emptyPath, JSON.stringify([...empty].sort()));
  console.log(`每日本益比：這次補 ${n} 天`);
}


// ------------------------------------------------------------ 休市日（事前存檔判斷「下一個交易日」用）

/**
 * 證交所公告的休市日（今年＋明年），只留平日、而且「市場無交易」的日子；「開始交易／最後交易」那類是有開市的。
 * 寫成 holidays.json（日期陣列）。抓不到就保留舊檔，不影響其他資料。
 */
async function holidaySchedule(dir: string): Promise<void> {
  const path = join(dir, 'holidays.json');
  const old = new Set(readJson<string[]>(path, []));
  const y = new Date(Date.now() + 8 * 3600_000).getUTCFullYear();
  let got = 0;
  for (const yy of [y, y + 1]) {
    try {
      const base = 'https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule?response=json';
      let j = await getJson(`${base}&queryYear=${yy - 1911}`);
      if (!(j?.data?.length > 0)) {
        await sleep(2000);
        j = await getJson(`${base}&date=${yy}0101`);
      }
      const rows: unknown[][] = j?.data ?? j?.tables?.[0]?.data ?? [];
      let n = 0;
      for (const r of rows) {
        // 欄位順序不固定（目前是 名稱、日期、說明），在整列找日期欄
        const cells = r.map((c) => String(c ?? '').trim());
        let d = '';
        let di = -1;
        for (let i = 0; i < cells.length && !d; i++) {
          const m = cells[i].match(/^(\d{2,4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/);
          if (!m) continue;
          const yr = Number(m[1]) < 1000 ? Number(m[1]) + 1911 : Number(m[1]);
          d = `${yr}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
          di = i;
        }
        if (!d) continue;
        const text = cells.filter((_, i) => i !== di).join(' ');
        if (/開始交易|最後交易|開始集中交易/.test(text) && !/放假|休市|無交易/.test(text)) continue;
        const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
        if (wd === 0 || wd === 6) continue;
        old.add(d);
        got++;
        n++;
      }
      if (n === 0) console.log(`休市日 ${yy} 沒解析到：stat=${j?.stat} queryYear=${j?.queryYear} total=${j?.total} fields=${JSON.stringify(j?.fields)} 第一列=${JSON.stringify(rows[0])}`);
      await sleep(2000);
    } catch (e) {
      console.log(`休市日 ${yy}：${(e as Error).message}`);
    }
  }
  writeFileSync(path, JSON.stringify([...old].sort()));
  console.log(`休市日：抓到 ${got} 筆，共 ${old.size} 天`);
}

// ------------------------------------------------------------ 除權息明細（回測還原股價用）

type ExRow = [string, string, number, number, number, string];

/** 某一年的除權息明細：[日期, 代號, 除權息前收盤, 參考價, 權值+息值, 權/息]。 */
async function exRightsYear(year: number): Promise<ExRow[]> {
  const out: ExRow[] = [];
  const tw = await getJson(`https://www.twse.com.tw/rwd/zh/exRight/TWT49U?startDate=${year}0101&endDate=${year}1231&response=json`);
  if (tw?.stat !== 'OK') throw new Error(`TWT49U ${year}：${tw?.stat}`);
  const f = (name: string) => tw.fields.findIndex((x: string) => x.startsWith(name));
  for (const r of tw.data ?? []) {
    const date = String(r[f('資料日期')]).match(/(\d+)年(\d+)月(\d+)日/);
    const code = String(r[f('股票代號')]).trim();
    if (!date || !exWanted(code)) continue;
    out.push([`${Number(date[1]) + 1911}-${date[2]}-${date[3]}`, code, num(r[f('除權息前收盤價')]), num(r[f('除權息參考價')]), num(r[f('權值+息值')]), String(r[f('權/息')]).trim()]);
  }
  await sleep(2500);
  const tp = await getJson(`https://www.tpex.org.tw/www/zh-tw/bulletin/exDailyQ?startDate=${year}%2F01%2F01&endDate=${year}%2F12%2F31&response=json`);
  const table = (tp?.tables ?? []).find((t: any) => Array.isArray(t.fields) && t.fields.includes('代號'));
  if (table) {
    const g = (name: string) => table.fields.indexOf(name);
    for (const r of table.data ?? []) {
      const date = rocToIso(String(r[g('除權息日期')]));
      const code = String(r[g('代號')]).trim();
      if (!date || !exWanted(code)) continue;
      out.push([date, code, num(r[g('除權息前收盤價')]), num(r[g('除權息參考價')]), num(r[g('權值+息值')]), String(r[g('權/息')]).trim()]);
    }
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
}

async function exRightsHistory(dir: string): Promise<void> {
  const exDir = join(dir, 'exrights');
  mkdirSync(exDir, { recursive: true });
  const thisYear = new Date(Date.now() + 8 * 3600_000).getUTCFullYear();
  // 版本 2：加入 ETF。舊版只抓個股，所以過去的年份要重抓一次（抓完寫下標記）
  const marker = join(exDir, '.v2');
  const refetch = !existsSync(marker);
  let done = true;
  for (let y = Number(START.slice(0, 4)); y <= thisYear; y++) {
    const path = join(exDir, `${y}.json`);
    // 過去的年份只抓一次；今年每次更新
    if (y < thisYear && existsSync(path) && !(refetch && !readJson<ExRow[]>(path, []).some((r) => r[1].startsWith('00') && r[1].length > 4))) continue;
    if (timeUp()) {
      done = false;
      break;
    }
    if (timeUp()) break;
    try {
      const rows = await exRightsYear(y);
      writeFileSync(path, JSON.stringify(rows));
      console.log(`除權息 ${y}：${rows.length} 筆`);
    } catch (e) {
      done = false;
      console.log(`除權息 ${y} ✗ ${e}`);
    }
    await sleep(2500);
  }
  if (refetch && done) writeFileSync(marker, '');
}

// ------------------------------------------------------------ 加權指數日 K（回測比較基準）

async function taiexHistory(dir: string): Promise<void> {
  const idxDir = join(dir, 'index');
  mkdirSync(idxDir, { recursive: true });
  const path = join(idxDir, 'TAIEX.json');
  const rows = new Map(readJson<Array<[string, number, number, number, number]>>(path, []).map((r) => [r[0], r]));
  const now = new Date(Date.now() + 8 * 3600_000);
  const months: string[] = [];
  for (let d = new Date(`${START.slice(0, 7)}-01T00:00:00Z`); d <= now; d.setUTCMonth(d.getUTCMonth() + 1)) months.push(iso(d).slice(0, 7));
  const have = new Set([...rows.keys()].map((d) => d.slice(0, 7)));
  // 沒抓過的月份，加上這個月與上個月（可能還沒收完）
  // 最新的先抓（這個月、上個月），再往回補：回補量大時才不會輪不到今天
  const todo = months.filter((m, i) => !have.has(m) || i >= months.length - 2).reverse();
  for (const m of todo) {
    if (timeUp()) break;
    try {
      const j = await getJson(`https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_HIST?date=${m.replace('-', '')}01&response=json`);
      for (const r of j?.data ?? []) {
        const date = rocToIso(String(r[0]));
        if (date) rows.set(date, [date, num(r[1]), num(r[2]), num(r[3]), num(r[4])]);
      }
    } catch (e) {
      console.log(`加權指數 ${m} ✗ ${e}`);
    }
    await sleep(2500);
  }
  writeFileSync(path, JSON.stringify([...rows.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1))));
  console.log(`加權指數：${rows.size} 天`);
}

const dir = process.argv[2] ?? 'data';
mkdirSync(dir, { recursive: true });
if (PARTS.has('pe')) await peHistory(dir);
if (PARTS.has('index')) await taiexHistory(dir);
if (PARTS.has('index')) await holidaySchedule(dir);
if (PARTS.has('div')) await exRightsHistory(dir);
if (PARTS.has('ratios')) await ratioHistory(dir);
if (PARTS.has('events')) await eventHistory(dir);
if (PARTS.has('tdcc')) await tdccHistory(dir);
