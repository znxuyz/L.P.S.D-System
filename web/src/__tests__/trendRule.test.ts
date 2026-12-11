import { describe, expect, it } from 'vitest';
import { bottomDays, costModel, needsRebalance, trendStates, trendWeightAt, volStats } from '../../../scripts/lib/trendRule';

describe('趨勢部位規則（模擬帳戶與閉眼測試共用）', () => {
  it('站上要連續 conf 天高於均線 band 以上，跌破也一樣', () => {
    // 均線 5 天、緩衝 1%、確認 2 天
    const c = [100, 100, 100, 100, 100, 102, 103, 104, 100, 98, 97, 96];
    const { inTrend, upRun, dnRun } = trendStates(c, { maN: 5, band: 0.01, conf: 2 });
    expect(upRun.slice(4, 8)).toEqual([0, 1, 2, 3]);
    expect(inTrend.slice(0, 6).every((x) => !x)).toBe(true); // 只站上 1 天還不算
    expect(inTrend[6]).toBe(true);
    // 跌破要連續 2 天低於均線 1% 以上：第 1 天還在趨勢內，第 2 天才出場
    expect(dnRun[8]).toBe(1);
    expect(inTrend[8]).toBe(true);
    expect(dnRun[9]).toBe(2);
    expect(inTrend[9]).toBe(false);
  });

  it('均線資料不夠時不會站上', () => {
    const { inTrend } = trendStates([1, 2, 3, 4, 5], { maN: 200 });
    expect(inTrend.every((x) => !x)).toBe(true);
  });

  it('波動中位數只用當天以前的資料（不偷看未來）', () => {
    const c = Array.from({ length: 60 }, (_, i) => 100 * (1 + 0.01 * Math.sin(i)));
    const a = volStats(c);
    const b = volStats([...c, 200, 50, 300]); // 後面加上很誇張的行情
    expect(a.volMed.length).toBe(c.length + 1);
    for (let i = 0; i <= c.length; i++) expect(b.volMed[i]).toEqual(a.volMed[i]);
    for (let i = 0; i < c.length; i++) expect(b.vol20[i]).toEqual(a.vol20[i]);
  });

  it('持有比例：不在趨勢內為 0、最多 100%、依波動縮小', () => {
    const s = { inTrend: [false, true, true], bottomLeft: [0, 0, 0], vol20: [NaN, 0.2, 0.4], volMed: [NaN, NaN, 0.2, 0.2] };
    expect(trendWeightAt(-1, s)).toBe(0);
    expect(trendWeightAt(0, s)).toBe(0);
    expect(trendWeightAt(1, s)).toBe(1);
    expect(trendWeightAt(2, s)).toBeCloseTo(0.5);
    expect(trendWeightAt(2, s, false)).toBe(1);
  });

  it('斷頭抄底：沒有融資維持率資料就不會觸發', () => {
    const inTrend = Array(10).fill(false);
    expect(bottomDays(10, inTrend, () => undefined, { maN: 3 }).every((x) => x === 0)).toBe(true);
    const left = bottomDays(10, inTrend, (i) => (i === 4 ? 130 : 150), { maN: 3, hold: 3 });
    expect(left.slice(3, 9)).toEqual([0, 3, 2, 1, 0, 0]);
  });

  it('換手門檻：全進全出一定換，部分調整差超過 20% 才換', () => {
    expect(needsRebalance(0, 0.5, true)).toBe(true);
    expect(needsRebalance(0, 0, false)).toBe(false);
    expect(needsRebalance(0.5, 0, false)).toBe(true);
    expect(needsRebalance(0.1, 0, false)).toBe(false);
    expect(needsRebalance(0.7, 0.5, true)).toBe(false);
    expect(needsRebalance(0.75, 0.5, true)).toBe(true);
  });

  it('交易成本：手續費最低 20 元、零股價格差 0.5%、預算內最多買幾股', () => {
    const c = costModel();
    expect(c.buyCost(10, 1000)).toBe(10000 + 20);
    expect(c.buyCost(10, 1500)).toBeCloseTo(10000 + 20 + 500 * 10 * 1.005 + 20);
    expect(c.sellValue(10, 1000, 0.001)).toBeCloseTo(10000 - 20 - 10);
    const n = c.maxShares(37.5, 100000);
    expect(c.buyCost(37.5, n)).toBeLessThanOrEqual(100000);
    expect(c.buyCost(37.5, n + 1)).toBeGreaterThan(100000);
  });
});
