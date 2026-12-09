/**
 * 高値追従ストップ (TRAIL_STOP_R。src/engine/rTrail.ts)。実在の取引所へは送信しない (PaperBroker・合成の足だけ)。
 * - ストップ = エントリー後の有利な極値 (買いは高値、売りは安値) ∓ distanceR × 当初のリスク。極値の更新に合わせて引き上げ、緩めない
 * - 当初ストップより有利なときだけ使い、実効のストップは各ストップのうち最もきついもの。決済は trailing + rTrailStopExit
 * - 決済を自分で管理する戦略 (managesOwnExit) には掛けない。0 で無効 (従来と同一)
 * - バックテストはその足の高値でその足のストップを上げない (先読みなし)。仮想トレードも判定の後に極値を進める
 */
import { describe, expect, it } from "vitest";
import { runBacktest } from "../src/backtest/engine";
import { syntheticInstrument } from "../src/backtest/synthetic";
import { coreConfig as loadCoreConfig } from "../src/testing/runtime";
import type { Candle, EntryContext, Instrument, Quote, ShadowTradeRecord, Signal, Strategy, StrategyContext, TradeRecord } from "../src/core/types";
import { PaperBroker } from "../src/execution/paper";
import { DEFAULT_BREAKEVEN_SETTINGS, type BreakevenSettings } from "../src/engine/breakeven";
import {
  formatRTrailSettings, RTRAIL_DISABLED, rTrailEnabled, rTrailSettingsFromEnv, rTrailStopPrice, type RTrailSettings,
} from "../src/engine/rTrail";
import { PositionManager, type ExitPlan } from "../src/engine/positions";
import { exitReasonBreakdown, exitReasonKey, formatExitReasonRows } from "../src/engine/backtestValidation";
import { buildTradeRecord, TradeJournal } from "../src/learning/journal";
import { attributeTrade } from "../src/learning/attribution";
import { ShadowTracker, type PriceRange } from "../src/learning/shadow";
import { isStrategyTrailingExit, TUNER_RULES } from "../src/learning/tuner";
import { MemoryStore } from "../src/storage/memory";
import { buildTestRuntime, testConfig } from "../src/testing/runtime";

const T0 = Date.UTC(2026, 0, 5);
const MIN = 60_000;
const SYM = "AAA/USD";
const ON: RTrailSettings = { distanceR: 1 };

// ───────── 純粋な判定 ─────────

describe("高値追従ストップの判定 (純粋)", () => {
  it("設定: 既定 0 (無効)、0 または 0.3〜5 以外は起動時に拒否", () => {
    expect(rTrailSettingsFromEnv({})).toEqual({ distanceR: 0 });
    expect(rTrailSettingsFromEnv(loadCoreConfig({}).env)).toEqual({ distanceR: 0 });
    expect(rTrailSettingsFromEnv(loadCoreConfig({ TRAIL_STOP_R: "0" }).env)).toEqual({ distanceR: 0 });
    expect(rTrailSettingsFromEnv(loadCoreConfig({ TRAIL_STOP_R: "0.3" }).env)).toEqual({ distanceR: 0.3 });
    expect(rTrailSettingsFromEnv(loadCoreConfig({ TRAIL_STOP_R: "5" }).env)).toEqual({ distanceR: 5 });
    expect(() => loadCoreConfig({ TRAIL_STOP_R: "0.2" })).toThrow(/TRAIL_STOP_R=0.2 は不正です/);
    expect(() => loadCoreConfig({ TRAIL_STOP_R: "5.5" })).toThrow(/TRAIL_STOP_R=5.5 は不正です/);
    expect(() => loadCoreConfig({ TRAIL_STOP_R: "-1" })).toThrow(/TRAIL_STOP_R/);
    expect(rTrailEnabled(RTRAIL_DISABLED)).toBe(false);
    expect(rTrailEnabled(undefined)).toBe(false);
    expect(rTrailEnabled(ON)).toBe(true);
    expect(formatRTrailSettings(RTRAIL_DISABLED)).toBe("無効 (TRAIL_STOP_R=0)");
    expect(formatRTrailSettings(ON)).toBe("有効 (エントリー後の高値 (売りは安値) から当初のリスクの 1R 離れた位置へ、ストップを追従して引き上げ)");
  });

  it("買い = 極値 − distanceR × リスク、売り = 極値 + distanceR × リスク。無効・不正な入力・0 以下の結果は undefined", () => {
    expect(rTrailStopPrice(ON, "long", 103, 2)).toBe(101);
    expect(rTrailStopPrice({ distanceR: 1.5 }, "long", 103, 2)).toBe(100);
    expect(rTrailStopPrice(ON, "short", 97, 2)).toBe(99);
    expect(rTrailStopPrice(RTRAIL_DISABLED, "long", 103, 2)).toBeUndefined();
    expect(rTrailStopPrice(undefined, "long", 103, 2)).toBeUndefined();
    expect(rTrailStopPrice(ON, "long", 103, 0)).toBeUndefined();
    expect(rTrailStopPrice(ON, "long", 103, Number.NaN)).toBeUndefined();
    expect(rTrailStopPrice(ON, "long", 0, 2)).toBeUndefined();
    expect(rTrailStopPrice(ON, "long", Number.POSITIVE_INFINITY, 2)).toBeUndefined();
    // 結果が 0 以下 (買いの極値がリスクより小さい) は使わない
    expect(rTrailStopPrice(ON, "long", 1, 2)).toBeUndefined();
  });
});

// ───────── PositionManager (paper) ─────────

const INST: Instrument = {
  symbol: SYM, venue: "paper", assetClass: "crypto", baseCurrency: "AAA", quoteCurrency: "USD", tickSize: 0.01, lotSize: 0.001, minQty: 0.001,
  takerFeeRate: 0.001, makerFeeRate: 0.0005, allowShort: true, fixedFeePerOrder: 0.05,
};

const ctx: EntryContext = {
  regime: { label: "trend_up", trend: 0.5, trendStrength: 30, volatility: 0.01, volatilityPercentile: 0.5, spreadBps: 2 },
  confidence: 0.7, expectedEdgeBps: 50, costBps: 22, params: { stopAtr: 1 }, features: {}, riskMultiplier: 1, reason: "test",
};

const q = (mid: number, ts: number, half = 0.01): Quote => ({ ts, bid: mid - half, ask: mid + half });

function setup(o: { rTrail?: RTrailSettings; breakeven?: BreakevenSettings; ownExit?: boolean } = {}) {
  const clock = { t: T0, now() { return this.t; } };
  const store = new MemoryStore();
  const paper = new PaperBroker({ instruments: [INST], baseCurrency: "USD", initialEquity: 1_000_000, slippageBps: 0, clock });
  const journal = new TradeJournal({ store, mode: "paper" });
  const closed: TradeRecord[] = [];
  const pm = new PositionManager({
    journal, brokerFor: () => paper, onTradeClosed: (t) => closed.push(t), store, instrumentOf: () => INST,
    ...(o.rTrail ? { rTrail: o.rTrail } : {}),
    ...(o.breakeven ? { breakeven: o.breakeven } : {}),
    ...(o.ownExit ? { managesOwnExit: (id: string) => id === "s1" } : {}),
  });
  async function open(direction: "long" | "short", price: number, stop: number, plan: ExitPlan = {}, half = 0) {
    paper.onQuote(SYM, q(price, clock.t, half));
    const r = await paper.placeOrder({ clientId: `o-${clock.t}`, symbol: SYM, side: direction === "long" ? "buy" : "sell", type: "market", qty: "1", strategyId: "s1" });
    const f = r.fills[0];
    return pm.open(
      {
        mode: "paper", symbol: SYM, venue: "paper", assetClass: "crypto", strategyId: "s1", horizon: "scalp", direction, qty: 1, entryTs: clock.t,
        entryPrice: f.price, intendedEntryPrice: price, initialStop: stop, entryContext: ctx, entryFees: Number(f.fee), entryMid: price,
      },
      plan,
    );
  }
  async function tickAt(min: number, mid: number, half = 0.01) {
    clock.t = T0 + min * MIN;
    const quote = q(mid, clock.t, half);
    paper.onQuote(SYM, quote);
    return pm.onQuote(SYM, quote, clock.t);
  }
  const stopNow = () => pm.currentStop(pm.get(SYM)!);
  return { store, pm, closed, open, tickAt, stopNow };
}

describe("高値追従ストップ (PositionManager・paper)", () => {
  it("買い: 高値の更新に合わせてストップを引き上げ (1R = 2)、戻っても下げない。割ったら trailing + rTrailStopExit", async () => {
    const s = setup({ rTrail: ON });
    const p = await s.open("long", 100, 98);
    expect(p.entryPrice).toBe(100);
    // エントリー直後: 高値 = 建値 → 100 − 2 = 98 (当初ストップと同じ = 使わない)
    expect(s.stopNow()).toBe(98);
    expect(s.pm.trailingStop(s.pm.get(SYM)!)).toBeUndefined();
    expect((await s.tickAt(1, 101)).status).toBe("none");
    expect(s.stopNow()).toBe(99);
    expect((await s.tickAt(2, 103)).status).toBe("none");
    expect(s.stopNow()).toBe(101);
    expect(s.pm.view(s.pm.get(SYM)!).stopLoss).toBe(101);
    // 戻っても緩めない
    expect((await s.tickAt(3, 102)).status).toBe("none");
    expect(s.stopNow()).toBe(101);
    // bid 100.89 ≤ 101 → trailing
    const r = await s.tickAt(4, 100.9);
    expect(r.status).toBe("closed");
    expect(r.trade).toMatchObject({ exitReason: "trailing", rTrailStopExit: true, intendedExitPrice: 101 });
    expect(r.trade!.breakevenStopExit).toBeUndefined();
    expect(r.trade!.thesisStopExit).toBeUndefined();
    expect(isStrategyTrailingExit(r.trade!)).toBe(false);
    // 決済計画には何も保存しない (極値は journal が持つ)
    expect(s.store.listAudit({ type: "position.breakeven_armed" })).toHaveLength(0);
  });

  it("極値は仲値 (約定価格ではない): スプレッドがあっても価格が動かなければ決済しない (買い・売り)", async () => {
    for (const dir of ["long", "short"] as const) {
      const s = setup({ rTrail: { distanceR: 0.3 } });
      // 仲値 100・片側スプレッド 0.2 → 買いの約定 100.2 (売り 99.8)、当初ストップ 99 (売り 101) → リスク 1.2
      const p = await s.open(dir, 100, dir === "long" ? 99 : 101, {}, 0.2);
      expect(p.entryPrice).toBeCloseTo(dir === "long" ? 100.2 : 99.8, 9);
      // ストップ = 仲値 100 ∓ 0.3 × 1.2 (約定価格から測ると 99.84 / 100.16 になり bid 99.8 / ask 100.2 で即決済していた)
      expect(s.stopNow()).toBeCloseTo(dir === "long" ? 99.64 : 100.36, 9);
      expect((await s.tickAt(1, 100, 0.2)).status).toBe("none");
      expect(s.closed).toHaveLength(0);
    }
  });

  it("売り: 安値の更新に合わせてストップを引き下げる", async () => {
    const s = setup({ rTrail: ON });
    await s.open("short", 100, 102);
    expect(s.stopNow()).toBe(102);
    expect((await s.tickAt(1, 98)).status).toBe("none");
    expect(s.stopNow()).toBe(100);
    // ask 100.11 ≥ 100
    const r = await s.tickAt(2, 100.1);
    expect(r.status).toBe("closed");
    expect(r.trade).toMatchObject({ exitReason: "trailing", rTrailStopExit: true, intendedExitPrice: 100 });
  });

  it("当初ストップより下には置かない (distanceR = 2 で 1R 伸びただけなら当初ストップのまま、損切りは stop)", async () => {
    const s = setup({ rTrail: { distanceR: 2 } });
    await s.open("long", 100, 98);
    expect((await s.tickAt(1, 101)).status).toBe("none");
    // 101 − 4 = 97 < 98
    expect(s.stopNow()).toBe(98);
    expect((await s.tickAt(2, 101.5)).status).toBe("none");
    expect(s.stopNow()).toBe(98);
    const r = await s.tickAt(3, 97.9);
    expect(r.trade).toMatchObject({ exitReason: "stop" });
    expect(r.trade!.rTrailStopExit).toBeUndefined();
  });

  it("建値ストップと併用: きつい方を使い、決済した方の印だけを付ける", async () => {
    // 建値ストップが勝つ: 0.5R で発動 (≈ 100.25)、高値追従は 101.2 − 2 = 99.2
    const a = setup({ rTrail: ON, breakeven: { ...DEFAULT_BREAKEVEN_SETTINGS } });
    const pa = await a.open("long", 100, 98);
    expect((await a.tickAt(1, 101.2)).status).toBe("none");
    const be = a.pm.planOf(pa.id).breakeven!.stop;
    expect(be).toBeGreaterThan(99.2);
    expect(a.stopNow()).toBeCloseTo(be, 12);
    const ra = await a.tickAt(2, 100.2);
    expect(ra.trade).toMatchObject({ exitReason: "trailing", breakevenStopExit: true });
    expect(ra.trade!.rTrailStopExit).toBeUndefined();
    // 高値追従が勝つ: さらに 103 まで伸びれば 101 > 建値ストップ
    const b = setup({ rTrail: ON, breakeven: { ...DEFAULT_BREAKEVEN_SETTINGS } });
    const pb = await b.open("long", 100, 98);
    await b.tickAt(1, 101.2);
    await b.tickAt(2, 103);
    expect(b.pm.planOf(pb.id).breakeven).toBeDefined();
    expect(b.stopNow()).toBe(101);
    const rb = await b.tickAt(3, 100.9);
    expect(rb.trade).toMatchObject({ exitReason: "trailing", rTrailStopExit: true, intendedExitPrice: 101 });
    expect(rb.trade!.breakevenStopExit).toBeUndefined();
  });

  it("戦略のトレーリングの方がきつければそれを使い、印は付けない", async () => {
    const s = setup({ rTrail: ON });
    await s.open("long", 100, 98, { trailingStopPct: 0.005 });
    await s.tickAt(1, 103);
    // 103 × 0.995 = 102.485 > 101
    expect(s.stopNow()).toBeCloseTo(102.485, 9);
    const r = await s.tickAt(2, 102.4);
    expect(r.trade).toMatchObject({ exitReason: "trailing" });
    expect(r.trade!.rTrailStopExit).toBeUndefined();
    expect(isStrategyTrailingExit(r.trade!)).toBe(true);
  });

  it("決済を自分で管理する戦略 (managesOwnExit) の建玉には掛けない", async () => {
    const s = setup({ rTrail: ON, ownExit: true });
    await s.open("long", 100, 98);
    expect((await s.tickAt(1, 103)).status).toBe("none");
    expect(s.stopNow()).toBe(98);
    expect((await s.tickAt(2, 100.9)).status).toBe("none");
    expect(s.pm.get(SYM)).toBeDefined();
  });

  it("無効 (0・省略) なら従来と同一", async () => {
    const run = async (rTrail?: RTrailSettings) => {
      const s = setup(rTrail ? { rTrail } : {});
      await s.open("long", 100, 98);
      const out: string[] = [];
      for (const [m, mid] of [[1, 101], [2, 103], [3, 100.9], [4, 99], [5, 97.9]] as const) {
        const r = await s.tickAt(m, mid);
        out.push(`${r.status}|${r.trade?.exitReason ?? ""}|${r.trade?.intendedExitPrice ?? ""}|${s.pm.get(SYM) ? s.stopNow() : ""}`);
        if (r.status === "closed") break;
      }
      return { out, trade: s.closed[0] };
    };
    const none = await run();
    const off = await run(RTRAIL_DISABLED);
    expect(off.out).toEqual(none.out);
    expect(off.trade).toEqual({ ...none.trade, id: off.trade.id });
    expect(off.out.at(-1)).toBe("closed|stop|98|");
    expect(off.trade.rTrailStopExit).toBeUndefined();
    const on = await run(ON);
    expect(on.out.at(-1)).toBe("closed|trailing|101|");
    expect(on.trade.rTrailStopExit).toBe(true);
  });
});

// ───────── 記録・ParamTuner・決済理由の内訳 ─────────

describe("rTrailStopExit の記録・ParamTuner・決済理由の内訳", () => {
  const base = (): TradeRecord => ({
    id: "t1", mode: "paper", symbol: "BTC/USDT", venue: "paper", assetClass: "crypto", strategyId: "s1", horizon: "scalp", direction: "long",
    qty: 1, entryTs: T0, entryPrice: 100, intendedEntryPrice: 100, exitTs: T0 + MIN, exitPrice: 100.3, intendedExitPrice: 100.3, initialStop: 98,
    grossPnl: 0.3, fees: 0.2, netPnl: 0.1, returnPct: 0.001, rMultiple: 0.05, mfePct: 0.012, maePct: 0, exitReason: "trailing", entryContext: ctx,
    postExitMovePct: 0.02,
  });

  it("trailing のときだけ記録に付く (journal)", () => {
    const j = new TradeJournal({ mode: "paper" });
    const a = j.open({
      mode: "paper", symbol: SYM, venue: "paper", assetClass: "crypto", strategyId: "s1", horizon: "scalp", direction: "long", qty: 1, entryTs: T0,
      entryPrice: 100, intendedEntryPrice: 100, initialStop: 98, entryContext: ctx,
    });
    expect(buildTradeRecord(a, { id: a.id, exitPrice: 100.3, exitTs: T0 + MIN, exitReason: "trailing", rTrailStopExit: true }).rTrailStopExit).toBe(true);
    expect(buildTradeRecord(a, { id: a.id, exitPrice: 100.3, exitTs: T0 + MIN, exitReason: "stop", rTrailStopExit: true }).rTrailStopExit).toBeUndefined();
  });

  it("isStrategyTrailingExit と trail_loosen・exit_sooner の根拠から除く", () => {
    const strat = base();
    const rt: TradeRecord = { ...base(), rTrailStopExit: true };
    expect(isStrategyTrailingExit(strat)).toBe(true);
    expect(isStrategyTrailingExit(rt)).toBe(false);
    const loosen = TUNER_RULES.find((r) => r.id === "trail_loosen")!;
    expect(loosen.evidence(strat, attributeTrade(strat))).toBe(true);
    expect(loosen.evidence(rt, attributeTrade(rt))).toBe(false);
    const sooner = TUNER_RULES.find((r) => r.id === "exit_sooner")!;
    const lateExit = { causes: [{ code: "late_exit" as const, detail: "", weight: 1 }] } as unknown as ReturnType<typeof attributeTrade>;
    expect(sooner.evidence(strat, lateExit)).toBe(true);
    expect(sooner.evidence(rt, lateExit)).toBe(false);
  });

  it("決済理由の内訳: 印ごとに分けて 件数・勝率・平均R・合計R", () => {
    const t = (exitReason: TradeRecord["exitReason"], rMultiple: number, extra: Partial<TradeRecord> = {}) =>
      ({ exitReason, rMultiple, netPnl: rMultiple, ...extra }) as Pick<TradeRecord, "exitReason" | "rMultiple" | "netPnl">;
    expect(exitReasonKey({ exitReason: "trailing", rTrailStopExit: true })).toBe("トレーリング (高値追従)");
    expect(exitReasonKey({ exitReason: "trailing", breakevenStopExit: true })).toBe("トレーリング (建値)");
    expect(exitReasonKey({ exitReason: "trailing", thesisStopExit: true })).toBe("トレーリング (読み)");
    expect(exitReasonKey({ exitReason: "stop" })).toBe("損切り");
    const rows = exitReasonBreakdown([
      t("stop", -1), t("stop", -1.1), t("stop", -0.9),
      t("trailing", 2, { rTrailStopExit: true }), t("trailing", -0.5, { rTrailStopExit: true }),
      t("trailing", 0.1, { breakevenStopExit: true }),
      t("trailing", 1),
    ]);
    expect(rows.map((r) => r.key)).toEqual(["損切り", "トレーリング (高値追従)", "トレーリング", "トレーリング (建値)"]);
    expect(rows[0]).toMatchObject({ trades: 3, winRate: 0 });
    expect(rows[0].totalR).toBeCloseTo(-3, 12);
    expect(rows[0].avgR).toBeCloseTo(-1, 12);
    expect(rows[1]).toMatchObject({ trades: 2, winRate: 0.5, avgR: 0.75, totalR: 1.5 });
    const text = formatExitReasonRows(rows);
    expect(text).toContain("決済理由");
    expect(text).toContain("トレーリング (高値追従)");
    expect(text).toContain("+1.50R");
  });
});

// ───────── バックテスト ─────────

const ENTRY = 11;
const closeOf = (i: number) => T0 + (i + 1) * MIN;
const binst: Instrument = { ...syntheticInstrument({ takerFeeRate: 0.001, tickSize: 0, lotSize: 0, minQty: 0 }), makerFeeRate: 0.001 };
const SPREAD_BPS = 2;
const HS = SPREAD_BPS / 2 / 1e4;

function scripted(sig: Signal, ownExit = false): Strategy {
  return {
    id: "scripted", horizon: "scalp", assetClasses: ["crypto"], regimes: ["range"], primaryTimeframe: "1m", timeframes: ["1m"], warmup: 1,
    defaultParams: {}, paramBounds: {},
    ...(ownExit ? { managesOwnExit: true as const } : {}),
    evaluate: (c: StrategyContext) => (c.market.now === closeOf(ENTRY - 1) && !c.position ? sig : null),
  };
}
const sig = (direction: "long" | "short", stopLoss: number): Signal => ({
  strategyId: "scripted", horizon: "scalp", symbol: binst.symbol, direction, confidence: 0.7, expectedEdgeBps: 100,
  entry: { type: "market" }, stopLoss, maxHoldMs: 600 * MIN, reason: "scripted", features: {},
});
/** 足 (始値, 高値, 安値, 終値)。エントリー (足 ENTRY の始値 100) より前は 100 で平ら、最後の足の後はその終値で平ら */
function bars(after: Array<[number, number, number, number]>, n = 30): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const k = i - ENTRY;
    const [o, h, l, c] = k >= 0 && k < after.length ? after[k] : k >= after.length ? [after.at(-1)![3], after.at(-1)![3], after.at(-1)![3], after.at(-1)![3]] : [100, 100, 100, 100];
    out.push({ ts: T0 + i * MIN, open: o, high: h, low: l, close: c, volume: 100 });
  }
  return out;
}
const bt = (candles: Candle[], s: Signal, rTrail?: RTrailSettings, ownExit = false) =>
  runBacktest({ strategy: scripted(s, ownExit), instrument: binst, candles, spreadBps: SPREAD_BPS, slippageBps: 0, closeAtEnd: false, ...(rTrail ? { rTrail } : {}) });

describe("高値追従ストップ (バックテスト)", () => {
  // 買い: 始値 100 (約定 100.01)、損切り 98.01 → 1R = 2.0
  it("前の足までの高値 − 1R。エントリーの足・同じ足の高値ではストップを上げない (先読みなし)。割ったら trailing + rTrailStopExit", () => {
    const candles = bars([
      [100, 105, 99, 100], // ENTRY: 高値 105 でこの足のストップを 103 に上げれば安値 99 で決済してしまう → 決済しない (当初 98.01)
      [103.5, 104, 101.5, 103.5], // 前の足までの高値 105 → ストップ 103。安値 101.5 で割る → trailing
    ]);
    const r = bt(candles, sig("long", 98.01), ON);
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.entryPrice).toBeCloseTo(100 * (1 + HS), 12);
    const risk = 100 * (1 + HS) - 98.01;
    expect(t).toMatchObject({ exitReason: "trailing", rTrailStopExit: true, exitTs: closeOf(ENTRY + 1) });
    expect(t.intendedExitPrice).toBeCloseTo(105 - risk, 12);
    expect(t.breakevenStopExit).toBeUndefined();
    expect(isStrategyTrailingExit(t)).toBe(false);
  });

  it("始値でストップを越えていたら始値で決済 (窓開け。理由は trailing + rTrailStopExit)", () => {
    const candles = bars([
      [100, 105, 99, 100],
      [102, 102.5, 101.5, 102], // 始値 102 < ストップ ≈ 103
    ]);
    const r = bt(candles, sig("long", 98.01), ON);
    expect(r.trades[0]).toMatchObject({ exitReason: "trailing", rTrailStopExit: true, exitTs: T0 + (ENTRY + 1) * MIN });
    expect(r.trades[0].exitPrice).toBeCloseTo(102 * (1 - HS), 12);
  });

  it("同じ足で新高値を付けてから安値で戻しても、その足のストップは前の足までの高値で判定する", () => {
    const candles = bars([
      [100, 101, 99.9, 100.5], // 高値 101 → 次の足のストップ ≈ 99
      [100.5, 104, 99.5, 103.5], // この足の高値 104 で上げればストップ ≈ 102 → 安値 99.5 で決済。前の足までなら ≈ 99 → 決済しない
      [103.5, 103.6, 101.9, 102], // 前の足までの高値 104 → ストップ ≈ 102 → 安値 101.9 で決済
    ]);
    const r = bt(candles, sig("long", 98.01), ON);
    const risk = 100 * (1 + HS) - 98.01;
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ exitReason: "trailing", rTrailStopExit: true, exitTs: closeOf(ENTRY + 2) });
    expect(r.trades[0].intendedExitPrice).toBeCloseTo(104 - risk, 12);
  });

  it("売りも同じ (前の足までの安値 + 1R)", () => {
    const candles = bars([
      [100, 100.5, 97, 98],
      [98, 99.5, 97.5, 99.2],
    ]);
    const r = bt(candles, sig("short", 101.99), ON);
    const risk = 101.99 - 100 * (1 - HS);
    expect(r.trades[0]).toMatchObject({ exitReason: "trailing", rTrailStopExit: true });
    expect(r.trades[0].intendedExitPrice).toBeCloseTo(97 + risk, 12);
  });

  it("無効 (0・省略)・決済を自分で管理する戦略なら従来と同一", () => {
    const candles = bars([
      [100, 105, 99, 100],
      [103.5, 104, 101.5, 103.5],
      [103.5, 103.5, 97, 97],
    ]);
    const a = bt(candles, sig("long", 98.01));
    const b = bt(candles, sig("long", 98.01), RTRAIL_DISABLED);
    expect(b.trades).toEqual(a.trades);
    expect(b.equityCurve).toEqual(a.equityCurve);
    expect(a.trades[0].exitReason).toBe("stop");
    const own = bt(candles, sig("long", 98.01), ON, true);
    const ownOff = bt(candles, sig("long", 98.01), undefined, true);
    expect(own.trades).toEqual(ownOff.trades);
    expect(own.trades[0].rTrailStopExit).toBeUndefined();
  });
});

// ───────── 仮想トレード ─────────

describe("高値追従ストップ (仮想トレード)", () => {
  const inst = { symbol: "BTC/USDT", assetClass: "crypto" as const, takerFeeRate: 0.001 };
  const sq = (bid: number, ask: number) => ({ bid, ask });
  // エントリー: 仲値 100 (ask 100.1)、損切り 98.1 → 1R = 2。ストップ = 100 + (極値の R − 1) × 2
  const record = (tr: ShadowTracker, strategyId = "scalp_x") =>
    tr.record({
      instrument: inst, quote: sq(99.9, 100.1),
      signal: { strategyId, direction: "long", confidence: 0.7, expectedEdgeBps: 15, stopLoss: 98.1, maxHoldMs: 60 * MIN, horizon: "scalp" },
      regime: "range", reason: "lower_score", now: T0,
    });
  const tracker = (rTrail: RTrailSettings | undefined, closed: ShadowTradeRecord[] = [], ownExit = false) =>
    new ShadowTracker({
      store: new MemoryStore(), mode: "paper",
      options: { ...(rTrail ? { rTrail } : {}), ...(ownExit ? { managesOwnExit: () => true } : {}) },
      onClosed: (t) => closed.push(t),
    });
  /** 1m の確定足 (ts 以降に始まり、now までに確定した足の高値・安値) */
  const rangesOf = (candles: Array<{ ts: number; high: number; low: number }>, now: () => number) =>
    (_s: string, since: number): PriceRange | undefined => {
      const cs = candles.filter((c) => c.ts >= since && c.ts + MIN <= now());
      if (cs.length === 0) return undefined;
      return { high: Math.max(...cs.map((c) => c.high)), low: Math.min(...cs.map((c) => c.low)), lastCandleTs: Math.max(...cs.map((c) => c.ts)) };
    };

  it("極値は判定の後に進める。極値を更新した気配より前に始まった足では判定せず、それ以降の足で割ったら trailing", () => {
    const closed: ShadowTradeRecord[] = [];
    const tr = tracker(ON, closed);
    record(tr);
    let now = T0;
    const candles = [
      { ts: T0, high: 103, low: 100.5 }, // 気配で極値を更新した時刻 (T0 + 30 秒) より前に始まった足: 安値 100.5 は判定に使わない
      { ts: T0 + MIN, high: 102.6, low: 100.8 }, // 更新より後に始まった足: 安値 100.8 ≤ 101 で決済
    ];
    const rangeOf = rangesOf(candles, () => now);
    // 仲値 103 (+1.5R)。この判定では極値を進めるだけ (ストップは次の判定から 101)
    now = T0 + 30_000;
    expect(tr.update(now, () => sq(102.9, 103.1), { rangeOf })).toEqual([]);
    expect(tr.list()[0].rTrailPeakR).toBeCloseTo(1.5, 12);
    expect(tr.list()[0].rTrailPeakAt).toBe(T0 + 30_000);
    // 足 T0 (安値 100.5) が確定。気配 bid 102.4 > 101 → 決済しない
    now = T0 + MIN + 10_000;
    expect(tr.update(now, () => sq(102.4, 102.6), { rangeOf })).toEqual([]);
    // 足 T0 + 1m (安値 100.8) が確定 → trailing (ストップ 101 − 約定ずれ 1bp)
    now = T0 + 2 * MIN + 10_000;
    const [r] = tr.update(now, () => sq(101.5, 101.7), { rangeOf });
    expect(r).toMatchObject({ exitReason: "trailing" });
    expect(r.exitPrice).toBeCloseTo(101 * (1 - 0.0001), 9);
    expect("rTrailPeakR" in r).toBe(false);
    expect("rTrailPeakAt" in r).toBe(false);
    expect(closed).toHaveLength(1);
  });

  it("足の高値で上げたストップはその足の安値では判定せず、次の足から効く", () => {
    const tr = tracker(ON);
    record(tr);
    let now = T0;
    const candles = [
      { ts: T0, high: 104, low: 100 }, // 高値 104 (+2R) でこの足のストップを 102 にすれば安値 100 で決済してしまう
      { ts: T0 + MIN, high: 102.5, low: 101.9 },
    ];
    const rangeOf = rangesOf(candles, () => now);
    now = T0 + MIN + 5_000;
    expect(tr.update(now, () => sq(101.9, 102.1), { rangeOf })).toEqual([]);
    expect(tr.list()[0].rTrailPeakR).toBeCloseTo(2, 12);
    now = T0 + 2 * MIN + 5_000;
    const [r] = tr.update(now, () => sq(102.3, 102.5), { rangeOf });
    expect(r).toMatchObject({ exitReason: "trailing" });
    expect(r.exitPrice).toBeCloseTo(102 * (1 - 0.0001), 9);
  });

  it("無効 (0・省略)・決済を自分で管理する戦略なら従来どおり (決済しない)", () => {
    for (const [s, own] of [[undefined, false], [RTRAIL_DISABLED, false], [ON, true]] as const) {
      const tr = tracker(s, [], own);
      record(tr);
      expect(tr.update(T0 + 30_000, () => sq(102.9, 103.1))).toEqual([]);
      expect(tr.update(T0 + 2 * MIN, () => sq(100.5, 100.7))).toEqual([]);
      expect(tr.list()[0].rTrailPeakR).toBeUndefined();
    }
  });
});

// ───────── エンジンへの配線 ─────────

describe("高値追従ストップ (エンジンの設定)", () => {
  it("TradingEngine は TRAIL_STOP_R を読む (既定 0 = 無効)", async () => {
    for (const [env, want] of [[{}, 0], [{ TRAIL_STOP_R: "1.5" }, 1.5], [{ TRAIL_STOP_R: "0" }, 0]] as const) {
      const { runtime } = await buildTestRuntime({ config: testConfig({ ...env }) });
      expect(runtime.engine.rTrail).toEqual({ distanceR: want });
      await runtime.engine.stop();
    }
  });
});

describe("バックテストの基準足 (転換で決済の時間足に合わせる)", () => {
  it("転換で決済が有効なら 1 つ下の時間足を基準足にする。無効・same・対象外・決済を自分で管理する戦略は従来どおり", async () => {
    const { backtestBaseTimeframe } = await import("../src/engine/backtestCommand");
    const { DEFAULT_REVERSAL_SETTINGS } = await import("../src/engine/reversalExit");
    const st = (primaryTimeframe: Strategy["primaryTimeframe"], extra: Partial<Strategy> = {}) =>
      ({ id: "x", timeframes: [primaryTimeframe], primaryTimeframe, ...extra }) as Strategy;
    const rev = DEFAULT_REVERSAL_SETTINGS;
    expect(backtestBaseTimeframe(st("15m"), rev)).toBe("5m");
    expect(backtestBaseTimeframe(st("1h"), rev)).toBe("15m");
    expect(backtestBaseTimeframe(st("1m"), rev)).toBe("1m");
    expect(backtestBaseTimeframe(st("15m"))).toBe("15m");
    expect(backtestBaseTimeframe(st("15m"), { ...rev, enabled: false })).toBe("15m");
    expect(backtestBaseTimeframe(st("15m"), { ...rev, timeframe: "same" })).toBe("15m");
    expect(backtestBaseTimeframe(st("15m"), { ...rev, strategies: ["other"] })).toBe("15m");
    expect(backtestBaseTimeframe(st("4h", { managesOwnExit: true }), rev)).toBe("4h");
    // すでに細かい時間足を宣言していればそのまま (5m を持つ 1h の戦略 → 5m)
    expect(backtestBaseTimeframe({ ...st("1h"), timeframes: ["5m", "1h"] } as Strategy, rev)).toBe("5m");
    // 高値追従ストップが有効なら (転換で決済が無効・same でも) 1 つ下。決済を自分で管理する戦略は従来どおり
    expect(backtestBaseTimeframe(st("15m"), { ...rev, enabled: false }, ON)).toBe("5m");
    expect(backtestBaseTimeframe(st("15m"), { ...rev, timeframe: "same" }, ON)).toBe("5m");
    expect(backtestBaseTimeframe(st("15m"), undefined, { distanceR: 0 })).toBe("15m");
    expect(backtestBaseTimeframe(st("4h", { managesOwnExit: true }), rev, ON)).toBe("4h");
    // 上書き (--base-tf): 求めた基準足以下で割り切れるときだけ
    expect(backtestBaseTimeframe(st("15m"), undefined, undefined, "5m")).toBe("5m");
    expect(backtestBaseTimeframe(st("15m"), rev, undefined, "1m")).toBe("1m");
    expect(backtestBaseTimeframe(st("15m"), undefined, undefined, "1h")).toBe("15m");
    expect(backtestBaseTimeframe(st("1h"), undefined, undefined, "15m")).toBe("15m");
  });
});
