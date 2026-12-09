/**
 * JupiterFeed の日足 (1d): hub が 1d を求めたときだけ crypto (主要銘柄) の GeckoTerminal の日足を取る (ミームは取らない)・
 * 手元の 1m で 1 日分そろった日だけ集約する・再起動で欠けた日は確定後に GeckoTerminal から取り直す (取れなければ間隔を空けて回数まで)。
 * すべてオフライン (モックの fetch)。
 */
import { describe, expect, it } from "vitest";
import { JupiterClient } from "../src/market/jupiter/client";
import { GeckoTerminalClient } from "../src/market/jupiter/gecko";
import { DAY_REFRESH_MAX_ATTEMPTS, GECKO_DAY_SETTLE_MS, GECKO_RETRY_BACKOFF_MS, JupiterFeed } from "../src/market/feeds/jupiter";
import { MarketHub } from "@trading/core/market/hub";
import type { Timeframe } from "@trading/core/core/types";
import { fakeClock, type RecordedCall } from "./fixtures/jupiter/mockFetch";
import { BONK, createJupiterMock, DEFAULT_MOCK_TOKENS, poolOf, priceAt, SOL } from "./helpers/jupiterMock";

const MIN = 60_000;
const H = 3_600_000;
const DAY = 86_400_000;
const D0 = Date.UTC(2026, 10, 20);

type DayMode = { kind: "rows"; n: number } | { kind: "empty" } | { kind: "fail" };

/** 日足の行 (新しい順、形成中の足を含む)。値は mock と同じ priceAt から作る */
function dayRows(pool: string, now: number, n: number): number[][] {
  const t = DEFAULT_MOCK_TOKENS.find((x) => poolOf(x.mint) === pool)!;
  const rows: number[][] = [];
  for (let ts = Math.floor(now / DAY) * DAY; rows.length < n; ts -= DAY) {
    const op = priceAt(t, ts);
    const cl = priceAt(t, ts + DAY - 1);
    rows.push([ts / 1000, op, Math.max(op, cl) * 1.02, Math.min(op, cl) * 0.98, cl, 5_000]);
  }
  return rows;
}

/** day: 日足の応答 (limit = 取り直しは 3、backfill は 305) */
function setup(o: { start: number; timeframes: Timeframe[]; day?: (limit: number) => DayMode; pollMs?: number }) {
  const clock = fakeClock(o.start);
  const mock = createJupiterMock({ now: clock.now });
  const dayCalls: RecordedCall[] = [];
  // 日足だけここで返し、ほかは共通のモックへ (実 API へは送信しない)
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(url);
    const m = /^\/api\/v2\/networks\/solana\/pools\/([^/]+)\/ohlcv\/day$/.exec(u.pathname);
    if (!m) return mock.fetchImpl(input, init);
    dayCalls.push({ url, path: u.pathname, query: u.searchParams, headers: {}, at: clock.now() });
    const mode = o.day?.(Number(u.searchParams.get("limit") ?? 100)) ?? { kind: "rows", n: 183 };
    if (mode.kind === "fail") return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
    const n = mode.kind === "empty" ? 0 : Math.min(mode.n, Number(u.searchParams.get("limit") ?? 100));
    const body = { data: { attributes: { ohlcv_list: dayRows(m[1], clock.now(), n) } } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const client = new JupiterClient({ fetchImpl, now: clock.now, sleep: clock.sleep, ratePerSec: 100, burst: 100, retries: 0 });
  const gecko = new GeckoTerminalClient({ fetchImpl, now: clock.now, sleep: clock.sleep, callsPerMinute: 600, burst: 100, retries: 0 });
  const warns: string[] = [];
  const feed = new JupiterFeed({
    client, gecko, now: clock.now, pollMs: o.pollMs ?? 5_000, quoteSizeUsd: 50, networkFeeUsd: 0.02, minNotionalUsd: 5,
    timeframes: o.timeframes, historyBars: 300, onWarn: (m) => warns.push(m),
  });
  feed.addToken({ mint: SOL, symbol: "SOL", decimals: 9, assetClass: "crypto", liquidityUsd: 50_000_000, source: "fixed" });
  feed.addToken({ mint: BONK, symbol: "BONK", decimals: 5, assetClass: "meme", liquidityUsd: 2_000_000, source: "fixed" });
  const geckoKinds = () =>
    [...mock.calls.filter((c) => c.url.includes("geckoterminal")), ...dayCalls]
      .sort((a, b) => a.at - b.at)
      .map((c) => (c.path.endsWith("/pools") ? "pool" : `${c.path.split("/").pop()}:${c.query.get("aggregate")}`));
  /** 日足を取った銘柄 (プールから) */
  const dayMints = () => s.dayCalls.map((c) => DEFAULT_MOCK_TOKENS.find((t) => poolOf(t.mint) === c.path.split("/")[6])!.mint);
  const s = { clock, mock, feed, warns, dayCalls, geckoKinds, dayMints };
  return s;
}

const TFS: Timeframe[] = ["1m", "5m", "15m", "1h", "4h", "1d"];

/** hub と同じ読み方 (毎回 2000 本) で時計を進めながら回す */
async function run(s: ReturnType<typeof setup>, hub: MarketHub, untilTs: number, stepMs: number) {
  while (s.clock.now() < untilTs) {
    s.clock.advance(stepMs);
    await hub.poll();
    await s.feed.idle();
  }
}

describe("JupiterFeed: 日足 (1d)", () => {
  it("hub が 1d を求めると、crypto の銘柄だけ日足を 1 回 (ほかの時間足の後) 取り、確定した日足だけを昇順で返す (ミームは取らない)", async () => {
    const s = setup({ start: D0 + 10 * H, timeframes: TFS });
    await s.feed.fetchQuote("SOL/USDC");
    await s.feed.idle();
    expect(s.dayCalls.length).toBe(1);
    expect(s.dayMints()).toEqual([SOL]);
    expect(s.dayCalls.every((c) => c.query.get("aggregate") === "1" && c.query.get("limit") === "305")).toBe(true);
    const kinds = s.geckoKinds();
    // 既存の時間足の順番・回数はそのまま (ミームも 1m〜4h・5m は取る) で、日足は 5m の後に crypto の分だけ
    expect(kinds.slice(0, 13)).toEqual([
      "pool", "pool", "minute:1", "minute:1", "minute:15", "minute:15", "hour:1", "hour:1", "hour:4", "hour:4", "minute:5", "minute:5", "day:1",
    ]);
    const d = await s.feed.fetchCandles("SOL/USDC", "1d", 2000);
    // 183 行のうち形成中の今日を除く 182 本
    expect(d.length).toBe(182);
    expect(d.every((c, i) => c.ts % DAY === 0 && (i === 0 || c.ts === d[i - 1].ts + DAY))).toBe(true);
    expect(d.at(-1)!.ts).toBe(D0 - DAY);
    expect(d.every((c) => c.ts + DAY <= s.clock.now())).toBe(true);
    const st = s.feed.status().tokens;
    expect(st.find((t) => t.mint === SOL)!.backfilled).toContain("1d");
    expect(st.find((t) => t.mint === BONK)!.backfilled).not.toContain("1d");
    // ミームの日足は手元の 1m の集約だけ (1m の履歴は約 16.7 時間なので、起動直後は 1 日分そろった日が無い)
    expect((await s.feed.fetchCandles("BONK/USDC", "1d", 2000)).length).toBe(0);
  });

  it("1d を求めなければ日足は 1 回も取らない (既存の時間足の呼び出しは同じ)", async () => {
    const s = setup({ start: D0 + 10 * H, timeframes: ["1m", "5m", "15m", "1h", "4h"] });
    await s.feed.fetchQuote("SOL/USDC");
    await s.feed.idle();
    expect(s.dayCalls.length).toBe(0);
    const kinds = s.geckoKinds();
    expect(kinds.slice(0, 12)).toEqual(["pool", "pool", "minute:1", "minute:1", "minute:15", "minute:15", "hour:1", "hour:1", "hour:4", "hour:4", "minute:5", "minute:5"]);
    expect(kinds.slice(12).every((k) => k === "minute:1")).toBe(true);
    // 日の変わり目を越えても取り直さない
    const hub = new MarketHub({ feeds: [s.feed], clock: { now: s.clock.now }, timeframes: ["1m", "4h"], historyLimit: 300 });
    for (const i of await s.feed.listInstruments()) hub.watch(i, s.feed);
    await run(s, hub, D0 + DAY + 30 * MIN, 30 * MIN);
    expect(s.dayCalls.length).toBe(0);
  });

  it.each([
    ["少ない行", { kind: "rows", n: 4 } as DayMode, 3],
    ["空の応答", { kind: "empty" } as DayMode, 0],
    ["失敗", { kind: "fail" } as DayMode, 0],
  ])("日足が %s: hub の 1d はある分だけ、4h はそのまま", async (_n, mode, expected) => {
    const s = setup({ start: D0 + 10 * H, timeframes: TFS, day: () => mode });
    const hub = new MarketHub({ feeds: [s.feed], clock: { now: s.clock.now }, timeframes: ["1m", "4h", "1d"], historyLimit: 300 });
    for (const i of await s.feed.listInstruments()) hub.watch(i, s.feed);
    await hub.poll();
    await s.feed.idle();
    await hub.poll();
    const v = hub.getView("SOL/USDC", s.clock.now())!;
    expect((v.candles["1d"] ?? []).length).toBe(expected);
    expect(v.candles["4h"]!.length).toBeGreaterThan(250);
    expect(hub.lastError("SOL/USDC")).toBeUndefined();
    // 日足を取るのは crypto (SOL) だけ
    expect(new Set(s.dayMints())).toEqual(new Set([SOL]));
    if (mode.kind === "fail") {
      expect(s.feed.status().geckoErrors).toBeGreaterThan(0);
      expect(s.warns.some((w) => w.includes("GeckoTerminal の取得に失敗"))).toBe(true);
      expect(s.feed.status().tokens.every((t) => !t.backfilled.includes("1d") && t.backfilled.includes("4h"))).toBe(true);
      // 失敗は既存の規則で 5 分後に 1 回取り直す (その間は呼ばない)
      const n = s.dayCalls.length;
      s.clock.advance(4 * MIN);
      await hub.poll();
      await s.feed.idle();
      expect(s.dayCalls.length).toBe(n);
      s.clock.advance(2 * MIN);
      await hub.poll();
      await s.feed.idle();
      expect(s.dayCalls.length).toBe(n + 1);
      expect((hub.getView("SOL/USDC", s.clock.now())!.candles["1d"] ?? []).length).toBe(0);
    } else if (mode.kind === "empty") {
      // 取得済みだが空: 最後に確定した日が無いので取り直す (これも空)。以後は 5 分 → 15 分 → 60 分の後に、計 DAY_REFRESH_MAX_ATTEMPTS 回まで
      expect(s.dayCalls.length).toBe(2);
      s.clock.advance(4 * MIN);
      await hub.poll();
      await s.feed.idle();
      expect(s.dayCalls.length).toBe(2);
      await run(s, hub, s.clock.now() + 3 * H, 5 * MIN);
      expect(s.dayCalls.length).toBe(1 + DAY_REFRESH_MAX_ATTEMPTS);
      expect(s.warns.some((w) => w.includes("取り直しの回数を使い切りました"))).toBe(true);
    } else {
      // 最後に確定した日はあるので取り直さない
      expect(s.dayCalls.length).toBe(1);
    }
  });

  it("再起動が日の後半 (手元の 1m がその日の始まりを持たない): 一部の分から日足を作らず、確定 10 分後に GeckoTerminal から 1 回だけ取り直す (crypto だけ)", async () => {
    const start = D0 + 20 * H; // 1m の履歴 (1000 本 ≈ 16.7 時間) は 03:20 から
    const s = setup({ start, timeframes: TFS, pollMs: 30_000 });
    const hub = new MarketHub({ feeds: [s.feed], clock: { now: s.clock.now }, timeframes: ["1m", "4h", "1d"], historyLimit: 300 });
    for (const i of await s.feed.listInstruments()) hub.watch(i, s.feed);
    await hub.poll();
    await s.feed.idle();
    await hub.poll();
    const day = (sym: string) => hub.getView(sym, s.clock.now())!.candles["1d"] ?? [];
    expect(day("SOL/USDC").at(-1)!.ts).toBe(D0 - DAY);
    expect(s.dayCalls.length).toBe(1);
    // 日の確定 (翌 00:00) の直後: 手元の 1m は 1 日分そろっていないので今日 (D0) の日足は無い (一部から作らない)
    await run(s, hub, D0 + DAY + MIN, 30_000);
    expect(day("SOL/USDC").at(-1)!.ts).toBe(D0 - DAY);
    expect(s.dayCalls.length).toBe(1);
    // 確定から 10 分後に crypto の銘柄だけ 1 回取り直して D0 を足す (GeckoTerminal の値)
    await run(s, hub, D0 + DAY + GECKO_DAY_SETTLE_MS + MIN, 30_000);
    expect(s.dayCalls.length).toBe(2);
    expect(s.dayMints()).toEqual([SOL, SOL]);
    expect(s.dayCalls.slice(1).every((c) => c.query.get("limit") === "3")).toBe(true);
    const d = day("SOL/USDC");
    expect(d.at(-1)!.ts).toBe(D0);
    expect(d.at(-2)!.ts).toBe(D0 - DAY);
    const sol = DEFAULT_MOCK_TOKENS.find((t) => t.mint === SOL)!;
    expect(d.at(-1)!.open).toBeCloseTo(priceAt(sol, D0), 9);
    expect(d.at(-1)!.close).toBeCloseTo(priceAt(sol, D0 + DAY - 1), 9);
    // 同じ日には二度と取り直さない
    await run(s, hub, D0 + DAY + 2 * H, 5 * MIN);
    expect(s.dayCalls.length).toBe(2);
    // 一度返した日足は変わらない
    const last = day("SOL/USDC").at(-1)!;
    expect([last.ts, last.open, last.high, last.low, last.close]).toEqual([d.at(-1)!.ts, d.at(-1)!.open, d.at(-1)!.high, d.at(-1)!.low, d.at(-1)!.close]);
    // ミームは GeckoTerminal の日足を取らないので、1 日分そろわない D0 の日足は無い (手元の集約だけ)
    expect(day("BONK/USDC").length).toBe(0);
  }, 60_000);

  it("再起動が日の前半 (手元の 1m が 1 日分そろう): 日足は手元の 1m の集約で、確定後の取り直しはしない", async () => {
    const start = D0 + 10 * H; // 1m の履歴は前日 17:20 から → D0 の 00:00〜24:00 をすべて持つ
    const s = setup({ start, timeframes: TFS, pollMs: 30_000 });
    const hub = new MarketHub({ feeds: [s.feed], clock: { now: s.clock.now }, timeframes: ["1m", "4h", "1d"], historyLimit: 300 });
    for (const i of await s.feed.listInstruments()) hub.watch(i, s.feed);
    await hub.poll();
    await s.feed.idle();
    await run(s, hub, D0 + DAY + MIN, 30_000);
    const v = hub.getView("SOL/USDC", s.clock.now())!;
    const d = v.candles["1d"]!;
    expect(d.at(-1)!.ts).toBe(D0);
    const mins = v.candles["1m"]!.filter((c) => c.ts >= D0 && c.ts < D0 + DAY);
    expect(mins.length).toBe(DAY / MIN);
    expect(d.at(-1)!.open).toBe(mins[0].open);
    expect(d.at(-1)!.high).toBe(Math.max(...mins.map((c) => c.high)));
    expect(d.at(-1)!.low).toBe(Math.min(...mins.map((c) => c.low)));
    expect(d.at(-1)!.close).toBe(mins.at(-1)!.close);
    // 4h も同じ 1m の集約
    const h4 = v.candles["4h"]!.find((c) => c.ts === D0 + 20 * H)!;
    expect(h4.close).toBe(mins.at(-1)!.close);
    await run(s, hub, D0 + DAY + GECKO_DAY_SETTLE_MS + 5 * MIN, 30_000);
    expect(s.dayCalls.length).toBe(1);
    // OHLC は変わらない (出来高の「不明 → 分かった」だけは凍結の規則どおり変わりうる)
    const last = hub.getView("SOL/USDC", s.clock.now())!.candles["1d"]!.at(-1)!;
    expect([last.ts, last.open, last.high, last.low, last.close]).toEqual([d.at(-1)!.ts, d.at(-1)!.open, d.at(-1)!.high, d.at(-1)!.low, d.at(-1)!.close]);
  }, 60_000);

  it("日の途中で価格が 2 時間取れない (30 分を超える空白): 一部の分から日足を作らず、確定後に GeckoTerminal の日足を使う", async () => {
    const s = setup({ start: D0 + 10 * H, timeframes: TFS, pollMs: 30_000 });
    const hub = new MarketHub({ feeds: [s.feed], clock: { now: s.clock.now }, timeframes: ["1m", "4h", "1d"], historyLimit: 300 });
    for (const i of await s.feed.listInstruments()) hub.watch(i, s.feed);
    await hub.poll();
    await s.feed.idle();
    await run(s, hub, D0 + 15 * H, 30_000);
    s.clock.advance(2 * H); // ポーリングが止まっていた
    await run(s, hub, D0 + DAY + MIN, 30_000);
    expect(hub.getView("SOL/USDC", s.clock.now())!.candles["1d"]!.at(-1)!.ts).toBe(D0 - DAY);
    await run(s, hub, D0 + DAY + GECKO_DAY_SETTLE_MS + MIN, 30_000);
    const d = hub.getView("SOL/USDC", s.clock.now())!.candles["1d"]!;
    expect(d.at(-1)!.ts).toBe(D0);
    const sol = DEFAULT_MOCK_TOKENS.find((t) => t.mint === SOL)!;
    const op = priceAt(sol, D0);
    const cl = priceAt(sol, D0 + DAY - 1);
    expect(d.at(-1)!.high).toBeCloseTo(Math.max(op, cl) * 1.02, 9);
    expect(s.dayCalls.length).toBe(2);
  }, 60_000);

  it("起動が日の確定の直後: 確定から 10 分たっていない GeckoTerminal の日足は使わず、10 分後に取り直して足す", async () => {
    const s = setup({ start: D0 + 2 * MIN, timeframes: TFS, pollMs: 30_000 });
    const hub = new MarketHub({ feeds: [s.feed], clock: { now: s.clock.now }, timeframes: ["1m", "4h", "1d"], historyLimit: 300 });
    for (const i of await s.feed.listInstruments()) hub.watch(i, s.feed);
    await hub.poll();
    await s.feed.idle();
    await hub.poll();
    expect(hub.getView("SOL/USDC", s.clock.now())!.candles["1d"]!.at(-1)!.ts).toBe(D0 - 2 * DAY);
    await run(s, hub, D0 + GECKO_DAY_SETTLE_MS + MIN, 30_000);
    const d = hub.getView("SOL/USDC", s.clock.now())!.candles["1d"]!;
    expect(d.at(-1)!.ts).toBe(D0 - DAY);
    expect(d.at(-2)!.ts).toBe(D0 - 2 * DAY);
    expect(s.dayCalls.length).toBe(2);
  });

  it("setTimeframes で後から 1d を加えると、監視中の銘柄も次の裏の取得で日足を取る", async () => {
    const s = setup({ start: D0 + 10 * H, timeframes: ["1m", "5m", "15m", "1h", "4h"] });
    await s.feed.fetchQuote("SOL/USDC");
    await s.feed.idle();
    expect(s.dayCalls.length).toBe(0);
    s.feed.setTimeframes(TFS);
    s.clock.advance(5_000);
    await s.feed.refresh();
    await s.feed.idle();
    expect(s.dayCalls.length).toBe(1);
    expect((await s.feed.fetchCandles("SOL/USDC", "1d", 2000)).length).toBe(182);
    expect((await s.feed.fetchCandles("BONK/USDC", "1d", 2000)).length).toBe(0);
  });
  describe("確定した日足の取り直しの再試行 (一時的な失敗でその日を欠けたままにしない)", () => {
    // 再起動が日の後半: D0 は手元の 1m で 1 日分そろわないので、確定 10 分後に GeckoTerminal から取り直す
    const start = D0 + 20 * H;
    const settled = D0 + DAY + GECKO_DAY_SETTLE_MS;
    const refreshCalls = (s: ReturnType<typeof setup>) => s.dayCalls.filter((c) => c.query.get("limit") === "3");
    const makeHub = async (s: ReturnType<typeof setup>) => {
      const hub = new MarketHub({ feeds: [s.feed], clock: { now: s.clock.now }, timeframes: ["1m", "4h", "1d"], historyLimit: 300 });
      for (const i of await s.feed.listInstruments()) hub.watch(i, s.feed);
      await hub.poll();
      await s.feed.idle();
      await hub.poll();
      return hub;
    };

    it("取り直しが失敗 → 5 分後の再試行で取れて D0 を足す (ほかの時間足・気配に影響しない)", async () => {
      let refreshN = 0;
      const s = setup({ start, timeframes: TFS, pollMs: 30_000, day: (limit) => (limit === 3 && ++refreshN === 1 ? { kind: "fail" } : { kind: "rows", n: 183 }) });
      const hub = await makeHub(s);
      const day = () => hub.getView("SOL/USDC", s.clock.now())!.candles["1d"] ?? [];
      await run(s, hub, settled + MIN, 30_000);
      expect(refreshCalls(s).length).toBe(1);
      expect(day().at(-1)!.ts).toBe(D0 - DAY);
      expect(s.feed.status().geckoErrors).toBeGreaterThan(0);
      expect(s.warns.some((w) => w.includes("GeckoTerminal の取得に失敗"))).toBe(true);
      // 4h と気配はそのまま
      expect(hub.lastError("SOL/USDC")).toBeUndefined();
      expect(hub.getView("SOL/USDC", s.clock.now())!.candles["4h"]!.length).toBeGreaterThan(250);
      // 5 分たつまでは呼ばない
      await run(s, hub, settled + MIN + GECKO_RETRY_BACKOFF_MS[0] - 2 * MIN, 30_000);
      expect(refreshCalls(s).length).toBe(1);
      await run(s, hub, settled + 2 * MIN + GECKO_RETRY_BACKOFF_MS[0], 30_000);
      expect(refreshCalls(s).length).toBe(2);
      const d = day();
      expect(d.at(-1)!.ts).toBe(D0);
      expect(d.at(-2)!.ts).toBe(D0 - DAY);
      // 取れた日には二度と取り直さない
      await run(s, hub, D0 + DAY + 4 * H, 5 * MIN);
      expect(refreshCalls(s).length).toBe(2);
      expect(s.warns.some((w) => w.includes("欠けたまま"))).toBe(false);
    }, 60_000);

    it("失敗が続く: 5 分 → 15 分 → 60 分の間隔で計 DAY_REFRESH_MAX_ATTEMPTS 回で諦め、その日は欠けたまま (系列に誤った足は入らない)", async () => {
      const s = setup({ start, timeframes: TFS, pollMs: 30_000, day: (limit) => (limit === 3 ? { kind: "fail" } : { kind: "rows", n: 183 }) });
      const hub = await makeHub(s);
      await run(s, hub, settled + MIN, 30_000);
      await run(s, hub, D0 + DAY + 6 * H, MIN);
      const calls = refreshCalls(s);
      expect(calls.length).toBe(DAY_REFRESH_MAX_ATTEMPTS);
      for (let i = 1; i < calls.length; i++) expect(calls[i].at - calls[i - 1].at).toBeGreaterThanOrEqual(GECKO_RETRY_BACKOFF_MS[Math.min(i - 1, GECKO_RETRY_BACKOFF_MS.length - 1)]);
      expect(s.warns.some((w) => w.includes("取り直しの回数を使い切りました"))).toBe(true);
      // 以後その日は取り直さない
      await run(s, hub, D0 + DAY + 12 * H, 5 * MIN);
      expect(refreshCalls(s).length).toBe(DAY_REFRESH_MAX_ATTEMPTS);
      const d = hub.getView("SOL/USDC", s.clock.now())!.candles["1d"]!;
      expect(d.at(-1)!.ts).toBe(D0 - DAY);
      expect(d.every((c, i) => c.ts % DAY === 0 && (i === 0 || c.ts === d[i - 1].ts + DAY))).toBe(true);
      expect(hub.lastError("SOL/USDC")).toBeUndefined();
    }, 60_000);

    it("空の応答 (確定した日がまだ GeckoTerminal に出ていない) も取り直し、出たら足す", async () => {
      let refreshN = 0;
      const s = setup({ start, timeframes: TFS, pollMs: 30_000, day: (limit) => (limit === 3 && ++refreshN <= 2 ? { kind: "empty" } : { kind: "rows", n: 183 }) });
      const hub = await makeHub(s);
      const day = () => hub.getView("SOL/USDC", s.clock.now())!.candles["1d"] ?? [];
      await run(s, hub, settled + MIN, 30_000);
      expect(refreshCalls(s).length).toBe(1);
      expect(day().at(-1)!.ts).toBe(D0 - DAY);
      expect(s.warns.some((w) => w.includes("確定した日足がまだ GeckoTerminal にありません"))).toBe(true);
      await run(s, hub, settled + 2 * H, MIN);
      // 5 分後 (空) → 15 分後 (出た)
      expect(refreshCalls(s).length).toBe(3);
      expect(day().at(-1)!.ts).toBe(D0);
      expect(day().at(-2)!.ts).toBe(D0 - DAY);
      expect(s.warns.some((w) => w.includes("欠けたまま"))).toBe(false);
    }, 60_000);
  });
});
