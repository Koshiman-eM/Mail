/**
 * エンジン統合 (paper): 決済を自分で管理する戦略 (Strategy.managesOwnExit) の仮想トレードを、持ち主の戦略自身の決済シグナルで決済する。
 * 実物の trend_4h・mid_trend_follow の evaluate を観測専用 (OBSERVE_ONLY_STRATEGIES) で動かし、
 * (a) 仮想トレードが observe_only で記録される、(b) エントリー後に足が確定するまでは決済しない (持ち主の戦略を仮の建玉で評価しない)、
 * (c) 戦略の決済条件を満たす足が確定したティックで signal で決済される (損切り価格にも maxHold にも達していない)、
 * (d) 実際の注文は 1 件も出ていない、を確かめる。
 * 4 時間足の終値の列から足と気配を作る feed (オフライン)。
 *
 * シナリオは「戦略 + 足の列 + 期待」を渡す共通の形 (OwnExitScenario) にしている。trend_4h_filter・momentum_1d は
 * 別ブランチから入る予定でこのブランチにはまだ無いので、入ったら SCENARIOS に足す。
 */
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/appConfig";
import { buildRuntime } from "../src/engine/setup";
import { syntheticInstrument } from "@trading/core/backtest/synthetic";
import { TIMEFRAME_MS, type Candle, type Clock, type Instrument, type MarketDataFeed, type Quote, type Signal, type Strategy, type StrategyContext, type Timeframe } from "@trading/core/core/types";
import { mulberry32 } from "@trading/core/market/feeds/synthetic";
import { MemoryStore } from "@trading/core/storage/memory";
import { midTrendFollow } from "@trading/core/strategies/mid";
import { trend4h } from "@trading/core/strategies/trend";

const H4 = TIMEFRAME_MS["4h"];
const T0 = Date.UTC(2026, 0, 1);
const INST: Instrument = syntheticInstrument({ symbol: "SYN/USDT", tickSize: 0, lotSize: 0.0001, minQty: 0.0001 });
/** 4 時間足 k の開始時刻 */
const bar = (k: number) => T0 + k * H4;
/** 足が確定した直後のティック (足 k が確定 = 足 k+1 の開始 + 1 分) */
const afterClose = (k: number) => bar(k + 1) + 60_000;

/**
 * 4 時間足の終値の列から、どの時間足の足と気配も返す feed (手元の足を持つ feed として hub が毎回全体を取り直す)。
 * 価格: 4 時間足 i の開始から 30 分未満は前の足の終値、それ以降は足 i の終値。4 時間足以上の足には上下に wick を付ける
 */
class FourHourFeed implements MarketDataFeed {
  readonly venue = INST.venue;
  readonly candlesAreLocal = true;
  constructor(private readonly closes: number[], private readonly wick: number, private readonly clock: Clock) {}
  private closeOf(i: number): number {
    return this.closes[Math.max(0, Math.min(this.closes.length - 1, i))];
  }
  private priceAt(t: number): number {
    const i = Math.floor((t - T0) / H4);
    return t - bar(i) < 30 * 60_000 ? this.closeOf(i - 1) : this.closeOf(i);
  }
  async listInstruments(): Promise<Instrument[]> {
    return [{ ...INST }];
  }
  async fetchCandles(_symbol: string, tf: Timeframe, limit: number): Promise<Candle[]> {
    const ms = TIMEFRAME_MS[tf];
    const now = this.clock.now();
    const last = Math.floor((now - T0) / ms);
    const out: Candle[] = [];
    for (let k = Math.max(0, last - limit + 1); k <= last; k++) {
      const ts = T0 + k * ms;
      const open = this.priceAt(ts);
      const close = this.priceAt(ts + ms - 1);
      let hi = Math.max(open, close);
      let lo = Math.min(open, close);
      for (let i = Math.floor((ts - T0) / H4); bar(i) < ts + ms; i++) {
        hi = Math.max(hi, this.closeOf(i));
        lo = Math.min(lo, this.closeOf(i));
      }
      const w = ms >= H4 ? this.wick : 0;
      out.push({ ts, open, high: hi + w, low: lo - w, close, volume: 1000 });
    }
    return out;
  }
  async fetchQuote(): Promise<Quote> {
    const now = this.clock.now();
    const mid = this.priceAt(now);
    return { ts: now, bid: mid * (1 - 1e-5), ask: mid * (1 + 1e-5), last: mid };
  }
}

/** 持ち主の戦略の評価を数える (position 付き = 仮想トレードの決済シグナルの評価) */
function counted(s: Strategy) {
  const withPosition: number[] = [];
  const wrapped: Strategy = {
    ...s,
    evaluate(ctx: StrategyContext): Signal | null {
      if (ctx.position) withPosition.push(ctx.market.now);
      return s.evaluate(ctx);
    },
  };
  return { strategy: wrapped, withPosition };
}

async function runtime(closes: number[], wick: number, strategy: Strategy, startBar: number, env: Record<string, string> = {}) {
  const clock: Clock & { t: number } = { t: afterClose(startBar), now() { return this.t; } };
  const store = new MemoryStore();
  const feed = new FourHourFeed(closes, wick, clock);
  const config = loadConfig({
    NODE_ENV: "test", VENUES: "synthetic", DB_PATH: "memory", BASE_CURRENCY: "USD", LIMIT_ENTRY: "false", OBSERVE_ONLY_STRATEGIES: strategy.id, ...env,
  });
  const rt = await buildRuntime(config, {
    clock, store, intelSources: [], ai: null, rng: mulberry32(7), strategies: [strategy], markets: [{ feed, instruments: [INST] }], engine: { liveAccountCacheMs: 0 },
  });
  const placeOrder = vi.spyOn(rt.brokerSet.paper!, "placeOrder");
  const tickTo = async (t: number) => {
    clock.t = t;
    return rt.engine.tick(t);
  };
  const close = async () => {
    await rt.engine.stop();
    rt.close();
  };
  return { rt, store, tickTo, placeOrder, close };
}

/** 戦略 + 足の列 + 期待 */
interface OwnExitScenario {
  name: string;
  strategy: Strategy;
  /** 4 時間足の終値 (足 0 から) */
  closes: number[];
  wick: number;
  /** エントリーのシグナルを出す足 (この足が確定した次のティックで仮想トレードを記録する) */
  entryBar: number;
  /** 戦略の決済条件を満たす足 (この足が確定したティックで signal で決済する) */
  exitBar: number;
  direction: "long" | "short";
  /** 決済の理由 (戦略の Signal.reason) に含まれる文言 (決済条件の確認) */
  exitReasonText: string;
}

const UP = Array.from({ length: 120 }, (_, k) => 100 + 0.1 * k);
const BREAK = UP.at(-1)! + 3;
const PULL_END = UP.at(-1)! - 1.2;
const RESUME_END = PULL_END + 3.6;

const SCENARIOS: OwnExitScenario[] = [
  {
    // 緩やかな上昇 → 足 120 でドンチャン 20 本の上抜け (エントリー) → 4 本上げて足 126 で終値の最高値 − 3 ATR を割る (シャンデリア)
    name: "trend_4h: シャンデリア割れ",
    strategy: trend4h,
    closes: [...UP, BREAK, BREAK + 1, BREAK + 2, BREAK + 3, BREAK + 4, BREAK + 3.5, BREAK, ...Array<number>(10).fill(BREAK)],
    wick: 0.3,
    entryBar: 120,
    exitBar: 126,
    direction: "long",
    exitReasonText: "シャンデリア",
  },
  {
    // 緩やかな上昇 (足 91 で EMA20/50 の上昇配列 + MACD 転換でエントリー) → 押し・再上昇 → 急落で MACD 悪化 + EMA50 割れ (足 135)
    name: "mid_trend_follow: MACD 悪化で EMA50 割れ",
    strategy: midTrendFollow,
    closes: [
      ...UP,
      ...[0.3, 0.6, 0.9, 1.1, 1.2].map((d) => UP.at(-1)! - d),
      ...[0.6, 1.2, 1.8, 2.4, 3.0, 3.6].map((d) => PULL_END + d),
      ...[0.2, -1.5, -3, -3.5, -4, -4.5].map((d) => RESUME_END + d),
    ],
    wick: 1,
    entryBar: 91,
    exitBar: 135,
    direction: "long",
    exitReasonText: "EMA50",
  },
];

describe("エンジン (paper): 観測専用の managesOwnExit の戦略の仮想トレードを持ち主の決済シグナルで決済する", () => {
  for (const sc of SCENARIOS) {
    it(sc.name, async () => {
      const { strategy, withPosition } = counted(sc.strategy);
      // 決済の理由の文言を確かめるため、仮の建玉の評価の結果を覚える
      const exits: Signal[] = [];
      const probe: Strategy = {
        ...strategy,
        evaluate(ctx) {
          const s = strategy.evaluate(ctx);
          if (ctx.position && s) exits.push(s);
          return s;
        },
      };
      const w = await runtime(sc.closes, sc.wick, probe, sc.entryBar - 1);
      try {
        // エントリーの前の足が確定したティック: まだシグナルなし
        await w.tickTo(afterClose(sc.entryBar - 1));
        expect(w.rt.engine.shadow!.list()).toHaveLength(0);
        // (a) エントリーのシグナルの足が確定したティックで observe_only の仮想トレード
        await w.tickTo(afterClose(sc.entryBar));
        const open = w.rt.engine.shadow!.list();
        expect(open).toHaveLength(1);
        expect(open[0]).toMatchObject({ reason: "observe_only", strategyId: sc.strategy.id, direction: sc.direction, ownExitTf: "4h", ownExitReplay: "full" });
        const entry = open[0];
        // (b) エントリー後の足が確定するまでは持ち主の戦略を仮の建玉で評価しない (エントリーのシグナルを出した足でも評価しない)
        await w.tickTo(afterClose(sc.entryBar) + 2 * 3_600_000);
        expect(withPosition).toHaveLength(0);
        expect(w.rt.engine.shadow!.size).toBe(1);
        // エントリー後の足が確定するたびに 1 回評価し、決済条件の足まで持ち続ける
        for (let k = sc.entryBar + 1; k < sc.exitBar; k++) {
          await w.tickTo(afterClose(k));
          await w.tickTo(afterClose(k) + 60_000);
          expect(w.store.listShadowTrades(), `足 ${k}`).toHaveLength(0);
        }
        expect(withPosition).toHaveLength(sc.exitBar - sc.entryBar - 1);
        // (c) 決済条件を満たす足が確定したティックで signal
        await w.tickTo(afterClose(sc.exitBar));
        const [t] = w.store.listShadowTrades();
        expect(t).toMatchObject({ id: entry.id, exitReason: "signal", reason: "observe_only", ownExitReplay: "full", exitTs: afterClose(sc.exitBar) });
        expect("ownExitTf" in t).toBe(false);
        expect(exits.at(-1)?.direction).toBe("flat");
        expect(exits.at(-1)?.reason).toContain(sc.exitReasonText);
        // 損切り価格にも maxHold にも達していない
        if (sc.direction === "long") expect(t.exitPrice).toBeGreaterThan(t.stopLoss);
        else expect(t.exitPrice).toBeLessThan(t.stopLoss);
        expect(t.exitTs - t.entryTs).toBeLessThan(t.maxHoldMs);
        // (d) 実際の注文は 1 件も無い
        expect(w.placeOrder).not.toHaveBeenCalled();
        expect(w.store.listTrades()).toHaveLength(0);
        expect(w.store.listAudit({ type: "engine.entry" })).toHaveLength(0);
        expect(w.rt.engine.positions.list()).toHaveLength(0);
      } finally {
        await w.close();
      }
    }, 120_000);
  }
});

/** 4 時間足で 1 回だけ買い、保有中 (position あり) なら必ず flat を返す戦略 */
function flatProbe(o: { own: boolean; id: string }): Strategy {
  let fired = false;
  const base = (): Omit<Signal, "direction" | "stopLoss"> => ({
    strategyId: o.id, horizon: "mid", symbol: INST.symbol, confidence: 0.8, expectedEdgeBps: 500, entry: { type: "market" },
    maxHoldMs: 5 * H4, reason: "probe", features: {},
  });
  return {
    id: o.id, horizon: "mid", assetClasses: ["crypto"], regimes: ["trend_up", "trend_down", "range", "high_vol", "low_liquidity"],
    primaryTimeframe: "4h", timeframes: ["4h"], warmup: 1, defaultParams: {}, paramBounds: {},
    ...(o.own ? { managesOwnExit: true as const } : {}),
    evaluate(ctx) {
      if (ctx.position) return { ...base(), direction: "flat", stopLoss: 0, reason: "probe exit" };
      if (fired) return null;
      fired = true;
      return { ...base(), direction: "long", stopLoss: ctx.market.quote.ask * 0.9, takeProfit: ctx.market.quote.ask * 1.2 };
    },
  };
}

describe("エンジン (paper): managesOwnExit の有無", () => {
  const FLAT = Array<number>(40).fill(100);

  it("managesOwnExit の probe: エントリー後の最初の確定足で signal", async () => {
    const { strategy, withPosition } = counted(flatProbe({ own: true, id: "own_flat_probe" }));
    const w = await runtime(FLAT, 0.2, strategy, 10);
    try {
      await w.tickTo(afterClose(10));
      expect(w.rt.engine.shadow!.list()[0]).toMatchObject({ reason: "observe_only", ownExitReplay: "full" });
      await w.tickTo(afterClose(10) + 3_600_000);
      expect(withPosition).toHaveLength(0);
      await w.tickTo(afterClose(11));
      expect(withPosition).toHaveLength(1);
      expect(w.store.listShadowTrades()[0]).toMatchObject({ exitReason: "signal", ownExitReplay: "full" });
      expect(w.placeOrder).not.toHaveBeenCalled();
    } finally {
      await w.close();
    }
  }, 60_000);

  it("managesOwnExit でない戦略: 持ち主の戦略を仮の建玉で評価せず、signal で閉じず、ownExitReplay も付かない (従来どおり)", async () => {
    const { strategy, withPosition } = counted(flatProbe({ own: false, id: "plain_flat_probe" }));
    const w = await runtime(FLAT, 0.2, strategy, 10);
    try {
      for (let k = 10; k <= 17 && w.store.listShadowTrades().length === 0; k++) await w.tickTo(afterClose(k));
      expect(withPosition).toHaveLength(0);
      const [t] = w.store.listShadowTrades();
      expect(t).toBeDefined();
      expect(t.exitReason).not.toBe("signal");
      expect("ownExitReplay" in t).toBe(false);
      expect(w.placeOrder).not.toHaveBeenCalled();
    } finally {
      await w.close();
    }
  }, 60_000);
});
