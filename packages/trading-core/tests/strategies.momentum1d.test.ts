/**
 * momentum_1d (中期・日足の時系列モメンタム。買いだけ)。すべて合成データ (オフライン)。
 * - エントリー: mom[i] = c[i] / c[i − 28] − 1 が 0 を上に越えた足 (mom[i − 1] <= 0) かつ 終値 > SMA50
 * - 損切り: 価格 − 3 ATR(14)。利確・汎用のトレーリングなし
 * - 決済: mom < 0 または 終値 < SMA50 (エントリー後に日足が 1 本以上確定してから)
 */
import { describe, expect, it } from "vitest";
import { runBacktest } from "../src/backtest/engine";
import { syntheticInstrument } from "../src/backtest/synthetic";
import { DEFAULT_OBSERVE_ONLY_STRATEGIES } from "../src/core/config";
import { TIMEFRAME_MS, type Candle, type Instrument, type PositionView, type RegimeFeatures, type StrategyContext } from "../src/core/types";
import { DEFAULT_REVERSAL_SETTINGS } from "../src/engine/reversalExit";
import { hubTimeframesFor } from "../src/engine/runtime";
import { isHoldLimitedStrategy } from "../src/engine/tempo";
import { atr, closesOf, sma } from "../src/indicators/series";
import { DEFAULT_STRUCTURE_TARGETS } from "../src/structure/settings";
import { strategyLabel } from "../src/strategies/labels";
import { MOMENTUM_HISTORY_BARS, momentum1d, momentumWarmupBars } from "../src/strategies/momentum";
import { getStrategy, managesOwnExit } from "../src/strategies/registry";
import { trend4h } from "../src/strategies/trend";

const D1 = TIMEFRAME_MS["1d"];
const T0 = Date.UTC(2024, 0, 1);

/** 終値の列から日足 (始値 = 前の終値、高値・安値 = 始値と終値の大きい方・小さい方 ± wick) */
function bars1d(closes: number[], wick = 0.5): Candle[] {
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    return { ts: T0 + i * D1, open: o, high: Math.max(o, c) + wick, low: Math.min(o, c) - wick, close: c, volume: 1000 };
  });
}

const REGIME: RegimeFeatures = { label: "range", trend: 0, trendStrength: 15, volatility: 0.02, volatilityPercentile: 0.5, spreadBps: 1 };

function ctxOf(
  c: Candle[], o: { position?: PositionView; params?: Record<string, number>; inst?: Partial<Instrument>; regime?: Partial<RegimeFeatures> } = {},
): StrategyContext {
  const last = c[c.length - 1];
  const now = last.ts + D1; // 末尾の足は確定済み
  return {
    market: {
      instrument: syntheticInstrument({ tickSize: 0, ...o.inst }),
      now,
      quote: { ts: now, bid: last.close * (1 - 1e-5), ask: last.close * (1 + 1e-5), last: last.close },
      candles: { "1d": c },
    },
    regime: { ...REGIME, ...o.regime },
    ...(o.position ? { position: o.position } : {}),
    params: { ...momentum1d.defaultParams, ...o.params },
    mode: "paper",
  };
}

const longPos = (openedAt: number, avgPrice: number): PositionView => ({
  symbol: "SYN/USDT", qty: 1, avgPrice, openedAt, strategyId: "momentum_1d", stopLoss: avgPrice * 0.7, highWater: avgPrice, lowWater: avgPrice,
});

/**
 * 60 本の下げ (200 → 約 101.7) → 30 本の横ばい (100) → 101 に小さく上げる足 (添字 90)。
 * 最後の足で 28 日モメンタムが 0 → プラスに転じる。SMA50 は下げの足を含むので終値より上、SMA30 は横ばいだけなので終値より下
 */
const crossCloses = () => [...Array.from({ length: 60 }, (_, k) => 200 - (100 / 60) * k), ...Array<number>(30).fill(100), 101];

describe("momentum_1d: 登録と既定値", () => {
  it("中期・crypto だけ・日足・trend_4h と同じレジーム・managesOwnExit。構造フィルターの対象外・既定で観測専用。表示名", () => {
    expect(getStrategy("momentum_1d")).toBe(momentum1d);
    expect(momentum1d).toMatchObject({ horizon: "mid", assetClasses: ["crypto"], primaryTimeframe: "1d", timeframes: ["1d"], managesOwnExit: true });
    expect(momentum1d.regimes).toEqual(trend4h.regimes);
    expect(momentum1d.defaultParams).toEqual({ lookbackBars: 28, trendSma: 50, stopAtr: 3, maxHoldBars: 365 });
    expect(momentum1d.paramBounds).toEqual({ lookbackBars: [21, 56], trendSma: [30, 80], stopAtr: [2, 4], maxHoldBars: [60, 730] });
    expect(momentum1d.defaultParams.tpAtr).toBeUndefined();
    expect(momentum1d.defaultParams.trailAtr).toBeUndefined();
    expect(momentum1d.warmup).toBe(momentumWarmupBars(28, 50));
    // パラメータの上限でも必要な本数は評価に使う固定の本数に収まる
    expect(momentumWarmupBars(56, 80)).toBeLessThanOrEqual(MOMENTUM_HISTORY_BARS);
    expect(managesOwnExit("momentum_1d")).toBe(true);
    expect(isHoldLimitedStrategy(momentum1d)).toBe(false);
    expect(DEFAULT_OBSERVE_ONLY_STRATEGIES.split(",")).toContain("momentum_1d");
    expect(DEFAULT_STRUCTURE_TARGETS).not.toContain("momentum_1d");
    expect(strategyLabel("momentum_1d")).toBe("中期・モメンタム (日足)");
  });

  it("hub の時間足: 1d を取り、転換で決済の時間足 (4h) は要らない", () => {
    expect(hubTimeframesFor([{ assetClass: "crypto" }], [momentum1d], { ...DEFAULT_REVERSAL_SETTINGS })).toEqual(["1m", "1d"]);
    expect(hubTimeframesFor([{ assetClass: "meme" }], [momentum1d])).toEqual(["1m"]);
  });
});

describe("momentum_1d: エントリー", () => {
  it("モメンタムが 0 を上に越えた足で、終値 > SMA なら買い。損切り = 価格 − 3 ATR、利確・汎用のトレーリングなし、最大保有 365 本", () => {
    const c = bars1d(crossCloses());
    const s = momentum1d.evaluate(ctxOf(c, { params: { trendSma: 30 } }))!;
    expect(s).not.toBeNull();
    expect(s.direction).toBe("long");
    const a = atr(c, 14).at(-1)!;
    const price = c.at(-1)!.close * (1 + 1e-5);
    expect(s.stopLoss).toBeCloseTo(price - 3 * a, 9);
    expect(s.takeProfit).toBeUndefined();
    expect(s.trailingStopPct).toBeUndefined();
    expect(s.maxHoldMs).toBe(365 * D1);
    expect(s.confidence).toBeGreaterThanOrEqual(0.5);
    expect(s.confidence).toBeLessThanOrEqual(1);
    // 期待値の目安は損切り幅 (利確・トレーリング幅が無い) × 確信度 (標準の buildEntrySignal)
    expect(s.expectedEdgeBps).toBeCloseTo(((3 * a) / price) * 1e4 * s.confidence, 6);
    expect(s.features.mom).toBeCloseTo(101 / 100 - 1, 12);
    expect(s.features.momPrev).toBe(0);
    expect(s.features.sma).toBeCloseTo(sma(closesOf(c), 30).at(-1)!, 9);
    expect(s.features.atr1d).toBeCloseTo(a, 9);
  });

  it("終値 <= SMA なら出さない (同じ足で SMA50 は終値より上)", () => {
    const c = bars1d(crossCloses());
    expect(c.at(-1)!.close).toBeLessThanOrEqual(sma(closesOf(c), 50).at(-1)!);
    expect(momentum1d.evaluate(ctxOf(c))).toBeNull();
  });

  it("前の足ですでにモメンタムがプラスなら出さない (0 を越えた足だけ)", () => {
    const c = bars1d([...crossCloses(), 102]);
    const s = momentum1d.evaluate(ctxOf(c, { params: { trendSma: 30 } }));
    expect(s).toBeNull();
  });

  it("足が足りなければ出さない", () => {
    const c = bars1d(crossCloses());
    expect(momentum1d.evaluate(ctxOf(c.slice(-(momentumWarmupBars(28, 30) - 1)), { params: { trendSma: 30 } }))).toBeNull();
    expect(momentum1d.evaluate(ctxOf(c.slice(-momentumWarmupBars(28, 30)), { params: { trendSma: 30 } }))?.direction).toBe("long");
  });

  it("低流動性のレジームでは入らない", () => {
    expect(momentum1d.evaluate(ctxOf(bars1d(crossCloses()), { params: { trendSma: 30 }, regime: { label: "low_liquidity" } }))).toBeNull();
  });

  it("売りは出さない: 下げの鏡像でも、空売りできる銘柄 (allowShort) でも", () => {
    const mirror = crossCloses().map((x) => 300 - x);
    const c = bars1d([...mirror, ...Array.from({ length: 60 }, (_, k) => mirror.at(-1)! - 1.5 * k)]);
    for (let k = 40; k <= c.length; k++) {
      for (const trendSma of [30, 50, 80]) {
        const s = momentum1d.evaluate(ctxOf(c.slice(0, k), { params: { trendSma }, inst: { allowShort: true } }));
        expect(s?.direction ?? null, `k=${k}`).not.toBe("short");
      }
    }
  });
});

describe("momentum_1d: 決済 (確定した日足の終値)", () => {
  /** 100 本の上げ (100 → 199) → 30 本の横ばい (199) → 195 */
  const momDown = () => [...Array.from({ length: 100 }, (_, k) => 100 + k), ...Array<number>(30).fill(199), 195];

  it("モメンタムがマイナスなら flat (終値はまだ SMA の上)", () => {
    const c = bars1d(momDown());
    const p = { lookbackBars: 21, trendSma: 80 };
    const s = momentum1d.evaluate(ctxOf(c, { position: longPos(T0 + 110 * D1, 199), params: p }))!;
    expect(s.direction).toBe("flat");
    expect(s.reason).toMatch(/モメンタムがマイナス/);
    expect(s.features.mom).toBeLessThan(0);
    expect(c.at(-1)!.close).toBeGreaterThan(s.features.sma);
    // 1 本前 (横ばい) はモメンタム 0・SMA の上なので持ち続ける
    expect(momentum1d.evaluate(ctxOf(c.slice(0, -1), { position: longPos(T0 + 110 * D1, 199), params: p }))).toBeNull();
  });

  it("終値が SMA を割ったら flat (モメンタムはまだプラス)", () => {
    // 100 本の上げ (100 → 199) → 170 に急落。56 日前 (144) よりは上なのでモメンタムはプラス、SMA50 (約 175) は割る
    const c = bars1d([...Array.from({ length: 100 }, (_, k) => 100 + k), 170]);
    const s = momentum1d.evaluate(ctxOf(c, { position: longPos(T0 + 90 * D1, 190), params: { lookbackBars: 56 } }))!;
    expect(s.direction).toBe("flat");
    expect(s.reason).toMatch(/SMA50 を割り込み/);
    expect(s.features.mom).toBeGreaterThan(0);
    // 上げの途中は持ち続ける
    expect(momentum1d.evaluate(ctxOf(c.slice(0, -1), { position: longPos(T0 + 90 * D1, 190), params: { lookbackBars: 56 } }))).toBeNull();
  });

  it("先読みなし: エントリー後に日足が確定していなければ (エントリー前の足が下げでも) 決済しない", () => {
    const c = bars1d(momDown());
    const p = { lookbackBars: 21, trendSma: 80 };
    // 最後の足が閉じた後 (= 次の足の始値) にエントリーした建玉
    const after = longPos(c.at(-1)!.ts + D1, 195);
    expect(momentum1d.evaluate(ctxOf(c, { position: after, params: p }))).toBeNull();
    // エントリーした足が閉じたら判定する
    const c2 = bars1d([...momDown(), 194]);
    expect(momentum1d.evaluate(ctxOf(c2, { position: after, params: p }))?.direction).toBe("flat");
  });
});

describe("momentum_1d: バックテスト (日足が主時間足)", () => {
  /** 下げ 40 日 (−0.5%/日) → 横ばい 55 日 → 上げ 60 日 (+0.8%/日) を 5 回 (決定的)。上げの初日にモメンタムが 0 を越え、終値は SMA50 (横ばい) の上 */
  const cycleCloses = () => {
    const out: number[] = [];
    let x = 100;
    for (let cyc = 0; cyc < 5; cyc++) {
      for (let k = 0; k < 40; k++) out.push((x *= 0.995));
      for (let k = 0; k < 55; k++) out.push(x);
      for (let k = 0; k < 60; k++) out.push((x *= 1.008));
    }
    return out;
  };

  it("合成の日足で取引し、戦略の決済シグナル (signal) で閉じた取引がある。会計が整合する", () => {
    const c = bars1d(cycleCloses(), 0.3);
    const r = runBacktest({ strategy: momentum1d, instrument: syntheticInstrument({ tickSize: 0 }), candles: c, baseTimeframe: "1d", spreadBps: 2, slippageBps: 1 });
    expect(r.trades.length).toBeGreaterThan(0);
    expect(r.trades.some((t) => t.exitReason === "signal")).toBe(true);
    for (const t of r.trades) {
      expect(t.strategyId).toBe("momentum_1d");
      expect(t.direction).toBe("long");
      expect(t.initialStop).toBeLessThan(t.intendedEntryPrice);
      // エントリーは日足の始値 (シグナルの足の次の足)
      expect((t.entryTs - T0) % D1).toBe(0);
    }
    const sumNet = r.trades.reduce((a, t) => a + t.netPnl, 0);
    expect(r.metrics.netPnl).toBeCloseTo(sumNet, 4);
  });
});
