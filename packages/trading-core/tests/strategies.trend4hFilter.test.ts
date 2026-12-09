/**
 * trend_4h_filter (trend_4h + 長期線フィルター)。すべて合成データ (オフライン)。
 * - エントリー: trend_4h と同じ条件 + 終値 > SMA(baseSma) (買い) / 終値 < SMA(baseSma) (売り)。SMA が定まらなければ入らない
 * - 決済: trend_4h と同一 (長期線では絞らない)
 */
import { describe, expect, it } from "vitest";
import { syntheticInstrument } from "../src/backtest/synthetic";
import { DEFAULT_OBSERVE_ONLY_STRATEGIES } from "../src/core/config";
import { TIMEFRAME_MS, type Candle, type PositionView, type RegimeFeatures, type Signal, type StrategyContext } from "../src/core/types";
import { closesOf, sma } from "../src/indicators/series";
import { DEFAULT_STRUCTURE_TARGETS } from "../src/structure/settings";
import { strategyLabel } from "../src/strategies/labels";
import { getStrategy, managesOwnExit } from "../src/strategies/registry";
import { TREND_HISTORY_BARS, trend4h, trend4hFilter, trendWarmupBars } from "../src/strategies/trend";

const H4 = TIMEFRAME_MS["4h"];
const T0 = Date.UTC(2026, 0, 1);

/** 終値の列から 4 時間足 (始値 = 前の終値、高値・安値 = 始値と終値の大きい方・小さい方 ± wick) */
function bars4h(closes: number[], wick = 0.3): Candle[] {
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    return { ts: T0 + i * H4, open: o, high: Math.max(o, c) + wick, low: Math.min(o, c) - wick, close: c, volume: 1000 };
  });
}

const REGIME: RegimeFeatures = { label: "trend_up", trend: 0.5, trendStrength: 30, volatility: 0.02, volatilityPercentile: 0.5, spreadBps: 1 };

function ctxOf(c: Candle[], strategyParams: Record<string, number>, o: { position?: PositionView; params?: Record<string, number> } = {}): StrategyContext {
  const last = c[c.length - 1];
  const now = last.ts + H4; // 末尾の足は確定済み
  return {
    market: {
      instrument: syntheticInstrument({ tickSize: 0 }),
      now,
      quote: { ts: now, bid: last.close * (1 - 1e-5), ask: last.close * (1 + 1e-5), last: last.close },
      candles: { "4h": c },
    },
    regime: REGIME,
    ...(o.position ? { position: o.position } : {}),
    params: { ...strategyParams, ...o.params },
    mode: "paper",
  };
}
const evalBase = (c: Candle[], o: Parameters<typeof ctxOf>[2] = {}) => trend4h.evaluate(ctxOf(c, trend4h.defaultParams, o));
const evalFilter = (c: Candle[], o: Parameters<typeof ctxOf>[2] = {}) => trend4hFilter.evaluate(ctxOf(c, trend4hFilter.defaultParams, o));

/** id・特徴量・理由以外 (向き・損切り・確信度・期待値・最大保有など) */
const core = (s: Signal) => {
  const { strategyId: _id, features: _f, reason: _r, ...rest } = s;
  return rest;
};

/** 緩やかな上昇 (1 本 +0.1) が n 本 + 最後に上抜けの足 (+3) */
const breakoutCloses = (n: number) => {
  const u = Array.from({ length: n }, (_, k) => 100 + 0.1 * k);
  return [...u, u.at(-1)! + 3];
};

/** 長い下げ (220 本) → 80 本の上げ → 上抜け。trend_4h は買うが、終値は SMA250 の下 (SMA150 の上) */
const belowSmaBreakout = () => {
  const down = Array.from({ length: 220 }, (_, k) => 300 - 0.8 * k);
  const up = Array.from({ length: 80 }, (_, k) => down.at(-1)! + 0.3 * (k + 1));
  return [...down, ...up, up.at(-1)! + 3];
};

describe("trend_4h_filter: 登録と既定値", () => {
  it("trend_4h と同じ時間足・レジーム・パラメータ + baseSma (250、150〜280)。managesOwnExit。既定で観測専用。表示名", () => {
    expect(getStrategy("trend_4h_filter")).toBe(trend4hFilter);
    expect(trend4hFilter).toMatchObject({ horizon: "mid", assetClasses: ["crypto"], primaryTimeframe: "4h", timeframes: ["4h"], managesOwnExit: true });
    expect(trend4hFilter.regimes).toEqual(trend4h.regimes);
    expect(trend4hFilter.defaultParams).toEqual({ ...trend4h.defaultParams, baseSma: 250 });
    expect(trend4hFilter.paramBounds).toEqual({ ...trend4h.paramBounds, baseSma: [150, 280] });
    // trend_4h は変えない (baseSma を持たない)
    expect(trend4h.defaultParams.baseSma).toBeUndefined();
    expect(trend4h.paramBounds.baseSma).toBeUndefined();
    expect(trend4h.warmup).toBe(trendWarmupBars(20, 50, 6));
    expect(trend4hFilter.warmup).toBe(Math.max(trendWarmupBars(20, 50, 6), 250 + 5));
    // baseSma の上限は評価に使う本数に収まる
    expect(trend4hFilter.paramBounds.baseSma[1]).toBeLessThanOrEqual(TREND_HISTORY_BARS);
    expect(managesOwnExit("trend_4h_filter")).toBe(true);
    expect(DEFAULT_OBSERVE_ONLY_STRATEGIES.split(",")).toContain("trend_4h_filter");
    expect(DEFAULT_OBSERVE_ONLY_STRATEGIES.split(",")).not.toContain("trend_4h");
    expect(DEFAULT_STRUCTURE_TARGETS).not.toContain("trend_4h_filter");
    expect(strategyLabel("trend_4h_filter")).toBe("中期・ブレイクアウト トレンド (4 時間足・長期線フィルター)");
  });
});

describe("trend_4h_filter: エントリー", () => {
  it("終値が SMA250 の上: trend_4h と同じエントリー (向き・損切り・確信度・期待値。違うのは id・特徴量・理由だけ)", () => {
    const c = bars4h(breakoutCloses(290));
    const a = evalBase(c)!;
    const b = evalFilter(c)!;
    expect(a?.direction).toBe("long");
    expect(b).not.toBeNull();
    expect(core(b)).toEqual(core(a));
    expect(b.strategyId).toBe("trend_4h_filter");
    expect(b.trailingStopPct).toBeUndefined();
    expect(b.takeProfit).toBeUndefined();
    // 特徴量は trend_4h の分 + 長期線
    const smaNow = sma(closesOf(c.slice(-TREND_HISTORY_BARS)), 250).at(-1)!;
    expect(b.features.baseSma).toBeCloseTo(smaNow, 9);
    expect(b.features.baseSmaDistAtr).toBeCloseTo((c.at(-1)!.close - smaNow) / b.features.atr4h, 9);
    for (const [k, v] of Object.entries(a.features)) expect(b.features[k], k).toBe(v);
  });

  it("trend_4h は買うが終値が SMA250 の下なら出さない (baseSma を短くして SMA の上になれば出す)", () => {
    const c = bars4h(belowSmaBreakout());
    expect(evalBase(c)?.direction).toBe("long");
    const smaNow = sma(closesOf(c.slice(-TREND_HISTORY_BARS)), 250).at(-1)!;
    expect(c.at(-1)!.close).toBeLessThan(smaNow);
    expect(evalFilter(c)).toBeNull();
    // 前提の確認: 長期線だけで見送った (SMA150 なら上にある → 出す)
    const sma150 = sma(closesOf(c.slice(-TREND_HISTORY_BARS)), 150).at(-1)!;
    expect(c.at(-1)!.close).toBeGreaterThan(sma150);
    const ok = evalFilter(c, { params: { baseSma: 150 } });
    expect(ok?.direction).toBe("long");
    expect(core(ok!)).toEqual(core(evalBase(c)!));
  });

  it("売りの鏡像: 終値が SMA の下なら trend_4h と同じ売り、上なら出さない", () => {
    const down = bars4h(breakoutCloses(290).map((x) => 400 - x));
    expect(evalBase(down)?.direction).toBe("short");
    expect(core(evalFilter(down)!)).toEqual(core(evalBase(down)!));
    const aboveShort = bars4h(belowSmaBreakout().map((x) => 600 - x));
    expect(evalBase(aboveShort)?.direction).toBe("short");
    expect(evalFilter(aboveShort)).toBeNull();
  });

  it("足が baseSma より少なければ出さない (trend_4h は出す)", () => {
    const c = bars4h(breakoutCloses(120));
    expect(c.length).toBeLessThan(250);
    expect(evalBase(c)?.direction).toBe("long");
    expect(evalFilter(c)).toBeNull();
  });
});

describe("trend_4h_filter: 決済は trend_4h と同一 (長期線で絞らない)", () => {
  const longPos = (strategyId: string, openedAt: number, avgPrice: number): PositionView => ({
    symbol: "SYN/USDT", qty: 1, avgPrice, openedAt, strategyId, stopLoss: avgPrice - 5, highWater: avgPrice, lowWater: avgPrice,
  });

  /** 上抜けの次の足でエントリー → 10 本上げ → 下げ。prefix の本数で SMA が定まるか (NaN か) を変える */
  function scenario(n: number) {
    const base = breakoutCloses(n);
    const entryIdx = base.length;
    const peak = Array.from({ length: 10 }, (_, k) => base.at(-1)! + 1 + k);
    const down = Array.from({ length: 25 }, (_, k) => peak.at(-1)! - 1 - k);
    return { all: bars4h([...base, ...peak, ...down]), entryIdx, openedAt: T0 + entryIdx * H4, price: base.at(-1)! };
  }

  for (const [label, n, params] of [
    ["SMA が定まらない (足が少ない)", 120, {}],
    ["SMA が定まる", 290, {}],
    ["チャネルの決済 (シャンデリアなし)", 290, { trailAtr: 0 }],
    ["SMA が定まらない・チャネルの決済", 120, { trailAtr: 0 }],
  ] as const) {
    it(`${label}: 各足の決済シグナルが trend_4h と同じ`, () => {
      const { all, entryIdx, openedAt, price } = scenario(n);
      let fired = 0;
      for (let k = entryIdx - 1; k < all.length; k++) {
        const c = all.slice(0, k + 1);
        const a = evalBase(c, { position: longPos("trend_4h", openedAt, price), params });
        const b = evalFilter(c, { position: longPos("trend_4h_filter", openedAt, price), params });
        expect(b === null, `k=${k}`).toBe(a === null);
        if (a && b) {
          fired++;
          expect(b.direction).toBe("flat");
          expect(b.strategyId).toBe("trend_4h_filter");
          expect(a.strategyId).toBe("trend_4h");
          expect(b.reason).toBe(a.reason);
          expect(b.confidence).toBe(a.confidence);
        }
      }
      expect(fired).toBeGreaterThan(0);
    });
  }

  it("価格が SMA の下に落ちても、決済は trend_4h と同じ (長期線では決済しない)", () => {
    // SMA250 の下で建てた買い (filter では入らないが、設定を変える前の建玉などを想定) を持っていても決済の判定は同じ
    const closes = belowSmaBreakout();
    const entryIdx = closes.length;
    const all = bars4h([...closes, ...Array.from({ length: 30 }, (_, k) => closes.at(-1)! + (k < 8 ? k : 8 - 1.2 * (k - 8)))]);
    let fired = 0;
    for (let k = entryIdx; k < all.length; k++) {
      const c = all.slice(0, k + 1);
      const a = evalBase(c, { position: longPos("trend_4h", T0 + entryIdx * H4, closes.at(-1)!) });
      const b = evalFilter(c, { position: longPos("trend_4h_filter", T0 + entryIdx * H4, closes.at(-1)!) });
      expect(b?.reason).toBe(a?.reason);
      if (a) fired++;
    }
    expect(fired).toBeGreaterThan(0);
  });
});
