/**
 * 仮想トレード (見送ったシグナル) の、決済を自分で管理する戦略 (Strategy.managesOwnExit) の決済シグナルの再現 (ShadowTracker 単体)。
 * 持ち主の戦略の主時間足 (ownExitTf) の、エントリーの後に確定した足ごとに 1 回 exitSignalOf を呼び、true なら signal で決済する。
 * 合成データ (オフライン)。
 */
import { describe, expect, it, vi } from "vitest";
import { TIMEFRAME_MS, type Candle, type ShadowTradeRecord } from "../src/core/types";
import { renderShadow } from "../src/engine/report";
import {
  OWN_EXIT_REPLAY_LABEL, ShadowTracker, shadowOpenKey, summarizeShadowTrades, type ShadowOpen, type ShadowRecordInput,
} from "../src/learning/shadow";
import { MemoryStore } from "../src/storage/memory";

const HM = TIMEFRAME_MS["1h"];
const T0 = Date.UTC(2026, 0, 5);
/** 足 k (1h) の開始時刻 */
const bar = (k: number) => T0 + k * HM;
/** エントリー: 足 10 の開始 + 1 秒 (足 9 = エントリーのシグナルを出した足はエントリー時点で確定済み) */
const ENTRY = bar(10) + 1_000;
const OWN = "own_probe";
const SLIP_BPS = 2;
const inst = { symbol: "SYN/USDT", assetClass: "crypto" as const, takerFeeRate: 0.001 };
const QUOTE = { bid: 100, ask: 100.02 };

/** 1h 足 0〜k-1 (終値 100 の平らな足) */
const barsUpTo = (n: number): Candle[] => Array.from({ length: n }, (_, i) => ({ ts: bar(i), open: 100, high: 100.1, low: 99.9, close: 100, volume: 1 }));
/** now までに確定した 1h 足 */
const closedAt = (now: number) => barsUpTo(Math.floor((now - T0) / HM));

function input(o: Partial<ShadowRecordInput> = {}, sig: Partial<ShadowRecordInput["signal"]> = {}): ShadowRecordInput {
  return {
    instrument: inst,
    quote: QUOTE,
    signal: { strategyId: OWN, direction: "long", confidence: 0.7, expectedEdgeBps: 300, stopLoss: 95, maxHoldMs: 100 * HM, horizon: "mid", ...sig },
    regime: "trend_up",
    reason: "observe_only",
    now: ENTRY,
    ownExitTimeframe: "1h",
    ...o,
  };
}

const tracker = (store = new MemoryStore(), closed: ShadowTradeRecord[] = [], onError?: (w: string, e: unknown) => void) =>
  new ShadowTracker({
    store, mode: "paper", onClosed: (t) => closed.push(t), ...(onError ? { onError } : {}),
    options: { slippageBps: SLIP_BPS, managesOwnExit: (id) => id === OWN },
  });

type ExitFn = (o: Readonly<ShadowOpen>) => boolean | undefined;
const upd = (tr: ShadowTracker, now: number, exitSignalOf?: ExitFn, quote = QUOTE, extra: { ownExitTimeframeOf?: (id: string) => "1h" | undefined } = {}) =>
  tr.update(now, () => quote, { candlesOf: (_s, tf) => (tf === "1h" ? closedAt(now) : undefined), ...(exitSignalOf ? { exitSignalOf } : {}), ...extra });

describe("仮想トレード: 持ち主の戦略の決済シグナル (managesOwnExit)", () => {
  it("エントリー後に確定した足が無い間は exitSignalOf を呼ばない (エントリーのシグナルを出した足でも呼ばない)", () => {
    const tr = tracker();
    expect(tr.record(input())).toBe(true);
    const fn = vi.fn<ExitFn>(() => true);
    // 足 9 (エントリー時点で確定済み) が最後の確定足のまま
    for (const now of [ENTRY + 1_000, ENTRY + 30 * 60_000, bar(11) - 1]) expect(upd(tr, now, fn)).toEqual([]);
    expect(fn).not.toHaveBeenCalled();
    expect(tr.list()[0].ownExitBarTs).toBeUndefined();
  });

  it("エントリー後に確定した足で true → signal で決済 (決済側の気配 − 約定ずれ)。記録に ownExitReplay: full、時間足・判定済みの足は残さない", () => {
    const closed: ShadowTradeRecord[] = [];
    const tr = tracker(new MemoryStore(), closed);
    tr.record(input());
    const o = tr.list()[0];
    expect(o).toMatchObject({ ownExitTf: "1h", ownExitReplay: "full" });
    const seen: Readonly<ShadowOpen>[] = [];
    const [r] = upd(tr, bar(11) + 1_000, (x) => {
      seen.push({ ...x });
      return true;
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ strategyId: OWN, direction: "long", entryTs: ENTRY });
    expect(r.exitReason).toBe("signal");
    expect(r.exitPrice).toBeCloseTo(QUOTE.bid * (1 - SLIP_BPS / 10_000), 9);
    expect(r.ownExitReplay).toBe("full");
    expect("ownExitTf" in r).toBe(false);
    expect("ownExitBarTs" in r).toBe(false);
    expect(closed).toHaveLength(1);
    expect(tr.size).toBe(0);
    // 決済後は同じ銘柄・戦略・方向で新しい仮想トレードを記録できる
    expect(tr.record(input({ now: bar(11) + 2_000 }))).toBe(true);
  });

  it("売り: 決済は ask + 約定ずれ", () => {
    const tr = tracker();
    tr.record(input({}, { direction: "short", stopLoss: 105 }));
    const [r] = upd(tr, bar(11) + 1_000, () => true);
    expect(r).toMatchObject({ exitReason: "signal", direction: "short", ownExitReplay: "full" });
    expect(r.exitPrice).toBeCloseTo(QUOTE.ask * (1 + SLIP_BPS / 10_000), 9);
  });

  it("同じ確定足では 1 回だけ。false ならその足は判定済みで次の足でまた評価、undefined なら同じ足を取り直す、例外は握りつぶす", () => {
    const errors: string[] = [];
    const store = new MemoryStore();
    const tr = tracker(store, [], (w) => errors.push(w));
    tr.record(input());
    const no = vi.fn<ExitFn>(() => false);
    expect(upd(tr, bar(11) + 1_000, no)).toEqual([]);
    expect(upd(tr, bar(11) + 60_000, no)).toEqual([]);
    expect(no).toHaveBeenCalledTimes(1);
    expect(tr.list()[0].ownExitBarTs).toBe(bar(10));
    // 判定済みの足は保存される
    tr.flush();
    expect(store.kvGet<ShadowOpen[]>(shadowOpenKey("paper"))?.[0].ownExitBarTs).toBe(bar(10));
    // 次の足 (11) で再び評価
    const und = vi.fn<ExitFn>(() => undefined);
    expect(upd(tr, bar(12) + 1_000, und)).toEqual([]);
    expect(upd(tr, bar(12) + 2_000, und)).toEqual([]);
    expect(und).toHaveBeenCalledTimes(2);
    expect(tr.list()[0].ownExitBarTs).toBe(bar(10));
    // 例外: 握りつぶして undefined 扱い (取り直す)
    const boom = vi.fn<ExitFn>(() => {
      throw new Error("boom");
    });
    expect(upd(tr, bar(12) + 3_000, boom)).toEqual([]);
    expect(errors).toContain("shadow.ownExit");
    expect(tr.list()[0].ownExitBarTs).toBe(bar(10));
    // 同じ足 (11) で取り直して決済
    const [r] = upd(tr, bar(12) + 4_000, () => true);
    expect(r.exitReason).toBe("signal");
  });

  it("同じ判定で損切りに触れたら stop が先 (exitSignalOf は呼ばない)。maxHoldMs の時間切れは time。どちらも ownExitReplay は残る", () => {
    const a = tracker();
    a.record(input());
    const fn = vi.fn<ExitFn>(() => true);
    const [s] = upd(a, bar(11) + 1_000, fn, { bid: 94, ask: 94.02 });
    expect(s).toMatchObject({ exitReason: "stop", ownExitReplay: "full" });
    expect(fn).not.toHaveBeenCalled();
    const b = tracker();
    b.record(input({}, { maxHoldMs: HM }));
    const [t] = upd(b, bar(11) + 1_000, fn);
    expect(t).toMatchObject({ exitReason: "time", ownExitReplay: "full" });
    expect(fn).not.toHaveBeenCalled();
  });

  it("旧規則の未決済 (ownExitTf なし) は ownExitTimeframeOf で引き継ぎ、signal で決済して ownExitReplay: partial", () => {
    const store = new MemoryStore();
    // 更新前の規則で記録された未決済 (時間足・印なし)
    const old = tracker();
    old.record(input({ ownExitTimeframe: undefined }));
    const legacy = old.list()[0];
    expect(legacy.ownExitTf).toBeUndefined();
    expect(legacy.ownExitReplay).toBeUndefined();
    store.kvSet(shadowOpenKey("paper"), [legacy]);
    const closed: ShadowTradeRecord[] = [];
    const tr = tracker(store, closed);
    // exitSignalOf だけ (ownExitTimeframeOf なし) では引き継がない
    expect(upd(tr, bar(11) + 1_000, () => true)).toEqual([]);
    expect(tr.list()[0].ownExitTf).toBeUndefined();
    // 時間足が返らなければ引き継がない
    expect(upd(tr, bar(11) + 2_000, () => true, QUOTE, { ownExitTimeframeOf: () => undefined })).toEqual([]);
    expect(tr.list()[0].ownExitTf).toBeUndefined();
    const [r] = upd(tr, bar(11) + 3_000, () => true, QUOTE, { ownExitTimeframeOf: (id) => (id === OWN ? "1h" : undefined) });
    expect(r).toMatchObject({ exitReason: "signal", ownExitReplay: "partial", id: legacy.id });
    expect("ownExitTf" in r).toBe(false);
  });

  it("旧規則の未決済を引き継いだら保存する (まだ決済しなくても)", () => {
    const store = new MemoryStore();
    const old = tracker();
    old.record(input({ ownExitTimeframe: undefined }));
    store.kvSet(shadowOpenKey("paper"), old.list());
    const tr = tracker(store);
    upd(tr, ENTRY + 1_000, () => true, QUOTE, { ownExitTimeframeOf: () => "1h" });
    tr.flush();
    expect(store.kvGet<ShadowOpen[]>(shadowOpenKey("paper"))?.[0]).toMatchObject({ ownExitTf: "1h", ownExitReplay: "partial" });
  });

  it("managesOwnExit でない戦略: ownExitTimeframe を渡しても無視し、exitSignalOf を呼ばず、記録・決済は従来と同一", () => {
    const run = (withTf: boolean) => {
      const tr = tracker();
      tr.record(input(withTf ? {} : { ownExitTimeframe: undefined }, { strategyId: "scalp_x", maxHoldMs: 3 * HM }));
      const fn = vi.fn<ExitFn>(() => true);
      const open = tr.list()[0];
      const outs: ShadowTradeRecord[] = [];
      for (let k = 11; k <= 14 && outs.length === 0; k++) outs.push(...upd(tr, bar(k) + 1_000, fn));
      expect(fn).not.toHaveBeenCalled();
      return { open, rec: outs[0] };
    };
    const a = run(true);
    const b = run(false);
    expect(a.open.ownExitTf).toBeUndefined();
    expect(a.open.ownExitReplay).toBeUndefined();
    const strip = <T extends { id: string }>(x: T) => ({ ...x, id: "" });
    expect(strip(a.open)).toEqual(strip(b.open));
    expect(a.rec.exitReason).toBe("time");
    expect(strip(a.rec)).toEqual(strip(b.rec));
    expect("ownExitReplay" in a.rec).toBe(false);
  });

  it("exitSignalOf を渡さない update は従来どおり (決済シグナルで閉じない・旧規則の未決済も引き継がない)", () => {
    const tr = tracker();
    tr.record(input({}, { maxHoldMs: 3 * HM }));
    for (let k = 11; k <= 12; k++) expect(upd(tr, bar(k) + 1_000)).toEqual([]);
    expect(tr.list()[0].ownExitBarTs).toBeUndefined();
    const [t] = upd(tr, bar(13) + 1_000);
    expect(t).toMatchObject({ exitReason: "time", ownExitReplay: "full" });

    const store = new MemoryStore();
    const old = tracker();
    old.record(input({ ownExitTimeframe: undefined }));
    store.kvSet(shadowOpenKey("paper"), old.list());
    const tr2 = tracker(store);
    tr2.update(bar(11) + 1_000, () => QUOTE, { candlesOf: () => closedAt(bar(11) + 1_000), ownExitTimeframeOf: () => "1h" });
    expect(tr2.list()[0].ownExitTf).toBeUndefined();
    expect(tr2.list()[0].ownExitReplay).toBeUndefined();
  });

  it("足が無い (candlesOf なし・空) ときは判定しない", () => {
    const tr = tracker();
    tr.record(input());
    const fn = vi.fn<ExitFn>(() => true);
    expect(tr.update(bar(11) + 1_000, () => QUOTE, { exitSignalOf: fn })).toEqual([]);
    expect(tr.update(bar(11) + 1_000, () => QUOTE, { exitSignalOf: fn, candlesOf: () => [] })).toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("集計・レポート: 決済シグナルの再現の区分", () => {
  const rec = (strategyId: string, netR: number, ownExitReplay?: "full" | "partial"): ShadowTradeRecord => ({
    id: `x${Math.random()}`, mode: "paper", symbol: "SYN/USDT", assetClass: "crypto", strategyId, horizon: "mid", regime: "trend_up", direction: "long",
    reason: "observe_only", confidence: 0.7, expectedEdgeBps: 100, entryTs: T0, entryPrice: 100, entryMid: 100, entrySpread: 0.02, stopLoss: 95,
    maxHoldMs: HM, takerFeeRate: 0.001, slippageBps: 2, exitTs: T0 + HM, exitPrice: 101, exitReason: ownExitReplay ? "signal" : "time",
    grossR: netR, costR: 0, netR, mfeR: 0, maeR: 0, ...(ownExitReplay ? { ownExitReplay } : {}),
  });

  it("印のある戦略の全記録を 3 区分で集計する (印の無い戦略は入れない)。該当なしなら項目ごと省略", () => {
    const s = summarizeShadowTrades([rec("trend_4h", 1, "full"), rec("trend_4h", -0.5, "full"), rec("trend_4h", 0.2, "partial"), rec("trend_4h", -1), rec("scalp_x", 2)]);
    const by = Object.fromEntries((s.byOwnExitReplay ?? []).map((g) => [g.key, g]));
    expect(Object.keys(by).sort()).toEqual(
      [`trend_4h / ${OWN_EXIT_REPLAY_LABEL.full}`, `trend_4h / ${OWN_EXIT_REPLAY_LABEL.partial}`, `trend_4h / ${OWN_EXIT_REPLAY_LABEL.none}`].sort(),
    );
    expect(by[`trend_4h / ${OWN_EXIT_REPLAY_LABEL.full}`]).toMatchObject({ n: 2, wins: 1, sumNetR: 0.5 });
    expect(by[`trend_4h / ${OWN_EXIT_REPLAY_LABEL.partial}`]).toMatchObject({ n: 1, wins: 1 });
    expect(by[`trend_4h / ${OWN_EXIT_REPLAY_LABEL.none}`]).toMatchObject({ n: 1, wins: 0 });
    expect(OWN_EXIT_REPLAY_LABEL).toEqual({ full: "決済シグナルを再現", partial: "途中から再現 (旧規則で記録)", none: "再現なし (旧規則)" });
    expect(s.exitReasons.signal).toBe(3);

    const none = summarizeShadowTrades([rec("trend_4h", 1), rec("scalp_x", 2)]);
    expect("byOwnExitReplay" in none).toBe(false);
  });

  it("renderShadow: 区分があるときだけ表を出す。決済理由 signal は「シグナル」", () => {
    const s = summarizeShadowTrades([rec("trend_4h", 1, "full"), rec("trend_4h", -1)]);
    const out = renderShadow(s);
    expect(out).toContain("決済シグナルの再現 (決済を自分で管理する戦略)");
    expect(out).toContain(OWN_EXIT_REPLAY_LABEL.full);
    expect(out).toContain(OWN_EXIT_REPLAY_LABEL.none);
    expect(out).toContain("シグナル 1");
    const plain = renderShadow(summarizeShadowTrades([rec("trend_4h", 1)]));
    expect(plain).not.toContain("決済シグナルの再現");
  });
});
