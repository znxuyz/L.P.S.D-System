import { describe, expect, it } from 'vitest';
import { canArchive, firstTradingDayFrom12, nextTradingDay } from '../../../scripts/lib/archiveTime';

/** 台北時間 → epoch ms */
const tp = (s: string) => Date.parse(`${s}+08:00`);

describe('事前存檔的時間', () => {
  it('只在收盤後到下一個平日 08:45 前可以存', () => {
    expect(canArchive('2026-11-18', tp('2026-11-18T13:00:00'))).toBe(false); // 盤中
    expect(canArchive('2026-11-18', tp('2026-11-18T18:37:00'))).toBe(true); // 收盤後
    expect(canArchive('2026-11-18', tp('2026-11-19T08:30:00'))).toBe(true); // 隔天開盤前
    expect(canArchive('2026-11-18', tp('2026-11-19T09:00:00'))).toBe(false); // 隔天已經開盤
    // 週五收盤後到週一開盤前都可以
    expect(canArchive('2026-11-20', tp('2026-11-22T20:00:00'))).toBe(true);
    expect(canArchive('2026-11-20', tp('2026-11-23T10:00:00'))).toBe(false);
  });
});

describe('早上那份存檔的時間', () => {
  it('只能在下一個交易日 05:00～08:45 存', () => {
    expect(canArchive('2026-11-19', tp('2026-11-19T17:01:00'), true)).toBe(false); // 當天傍晚（還沒有美股、夜盤）
    expect(canArchive('2026-11-19', tp('2026-11-20T04:30:00'), true)).toBe(false);
    expect(canArchive('2026-11-19', tp('2026-11-20T07:13:00'), true)).toBe(true);
    expect(canArchive('2026-11-19', tp('2026-11-20T08:50:00'), true)).toBe(false);
    // 週五收盤 → 週一早上
    expect(canArchive('2026-11-20', tp('2026-11-21T07:13:00'), true)).toBe(false);
    expect(canArchive('2026-11-20', tp('2026-11-23T07:13:00'), true)).toBe(true);
  });
});

describe('平日休市日', () => {
  it('12/25 休市：早上那份要等 12/28（一）早上才存', () => {
    const closed = new Set(['2026-12-25']);
    expect(canArchive('2026-12-24', tp('2026-12-25T07:00:00'), true, closed)).toBe(false);
    expect(canArchive('2026-12-24', tp('2026-12-28T07:00:00'), true, closed)).toBe(true);
    // 晚上那份：放假期間到 12/28 08:45 前都可以
    expect(canArchive('2026-12-24', tp('2026-12-26T20:00:00'), false, closed)).toBe(true);
    expect(canArchive('2026-12-24', tp('2026-12-28T09:00:00'), false, closed)).toBe(false);
    // 沒有休市表時照舊（只跳週末）
    expect(canArchive('2026-12-24', tp('2026-12-25T07:00:00'), true, new Set())).toBe(true);
  });
});

describe('下一個交易日跳過休市日', () => {
  const closed = new Set(['2027-01-01', '2027-02-11', '2027-02-12']);
  it('12/31 之後是 1/4（1/1 元旦、1/2～1/3 週末）', () => {
    expect(nextTradingDay('2026-12-31', closed)).toBe('2027-01-04');
    expect(nextTradingDay('2026-12-31', new Set())).toBe('2027-01-01');
  });
  it('換股日：12 日休市就順延', () => {
    expect(firstTradingDayFrom12('2027-02', closed)).toBe('2027-02-15');
    expect(firstTradingDayFrom12('2027-01', closed)).toBe('2027-01-12');
    expect(firstTradingDayFrom12('2026-12', closed)).toBe('2026-12-14');
  });
});
