/**
 * Jupiter の主要銘柄 (crypto) と、主要銘柄の名前を名乗る別のトークン (なりすまし) の除外。オフライン (モック)。
 * 実例: 自動探索で BTC/USDC と表示されたミーム (資産クラス meme・損切り 8%) を取引していた
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/appConfig";
import type { Instrument } from "@trading/core/core/types";
import {
  DEFAULT_JUPITER_TOKENS, jupiterSettingsFromEnv, jupiterWatchKey, JupiterWatchManager, resolveFixedTokens, type PersistedWatch,
} from "../src/engine/jupiterWatch";
import { JupiterFeed } from "../src/market/feeds/jupiter";
import { JupiterClient } from "../src/market/jupiter/client";
import {
  DEFAULT_MAJOR_WATCH_SYMBOLS, isImpersonation, MAJOR_TOKENS, normalizeTokenSymbol, REJECT_CODE_LABELS, screenTokens,
} from "../src/market/jupiter/discovery";
import { isSolanaAddress } from "../src/market/jupiter/parse";
import type { JupiterToken } from "../src/market/jupiter/tokens";
import { MemoryStore } from "@trading/core/storage/memory";
import { fakeClock } from "./fixtures/jupiter/mockFetch";
import { createJupiterMock, JUP, MEMEA, SOL, type MockToken } from "./helpers/jupiterMock";

const T0 = Date.UTC(2026, 10, 20, 0, 0, 0);
const H = 3_600_000;
const DAY = 86_400_000;
const mintOf = (sym: string) => MAJOR_TOKENS.find((t) => t.symbol === sym)!.mint;
/** 本物でない mint (Solana のアドレスの形) */
const FAKE_BTC = "FakeBtcAAAAbbbbCCCCddddEEEEffffGGGGhhhh11";

/** すべての条件を満たすトークン */
const good = (mint: string, symbol: string): JupiterToken => ({
  mint, symbol, liquidity: 1_000_000, holderCount: 10_000, organicScore: 80, isVerified: true, tags: [],
  audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 20 },
  firstPool: { createdAt: T0 - 10 * DAY }, stats: {},
});
const codes = (t: JupiterToken) => screenTokens([t], {}, T0).rejected[0]?.reasons.map((r) => r.code) ?? [];

describe("主要銘柄 (MAJOR_TOKENS)", () => {
  it("cbBTC・WBTC・WETH・JTO・PYTH・RAY を足した (mint はアドレスの形・すべて check の照合の対象・重複なし)。既定の監視は SOL・JUP・cbBTC・WETH だけ", () => {
    expect(MAJOR_TOKENS.map((t) => t.symbol)).toEqual(["SOL", "USDC", "JUP", "USDT", "cbBTC", "WBTC", "WETH", "JTO", "PYTH", "RAY"]);
    for (const t of MAJOR_TOKENS) {
      expect(isSolanaAddress(t.mint)).toBe(true);
      expect(t.verify).toBe(true);
    }
    expect(new Set(MAJOR_TOKENS.map((t) => t.mint)).size).toBe(MAJOR_TOKENS.length);
    // 2026-12: WBTC (cbBTC と同じ BTC)・JTO・PYTH・RAY (trend_4h が儲からなかった・mint が未照合) を既定の監視から外した。
    // MAJOR_TOKENS には残す (crypto の分類・別名・なりすましの判定は同じ)
    expect(DEFAULT_MAJOR_WATCH_SYMBOLS).toEqual(["SOL", "JUP", "cbBTC", "WETH"]);
    for (const s of DEFAULT_MAJOR_WATCH_SYMBOLS) expect(MAJOR_TOKENS.some((t) => t.symbol === s)).toBe(true);
  });

  it("JUPITER_TOKENS の既定は主要銘柄 + 既定のミーム (設定の既定と一致)", () => {
    expect(DEFAULT_JUPITER_TOKENS).toBe("SOL,JUP,cbBTC,WETH,BONK,WIF,POPCAT,MEW");
    expect(loadConfig({}).env.JUPITER_TOKENS).toBe(DEFAULT_JUPITER_TOKENS);
    expect(jupiterSettingsFromEnv(loadConfig({}).env).tokens).toEqual(DEFAULT_JUPITER_TOKENS.split(","));
    expect(jupiterSettingsFromEnv({}).tokens).toEqual(DEFAULT_JUPITER_TOKENS.split(","));
  });

  it("固定の銘柄の解決: 主要銘柄は crypto (シンボルは既定の一覧の名前。API の表示名 ETH ではなく WETH)。トークン情報が無ければ既知の decimals", async () => {
    const clock = fakeClock(T0);
    const tokens: MockToken[] = [
      { mint: SOL, symbol: "SOL", decimals: 9, price: 150, liquidity: 5e7 },
      { mint: JUP, symbol: "JUP", decimals: 6, price: 1, liquidity: 1e7 },
      { mint: mintOf("WETH"), symbol: "ETH", decimals: 8, price: 3000, liquidity: 2e7 },
      { mint: mintOf("JTO"), symbol: "JTO", decimals: 9, price: 2, liquidity: 5e6 },
    ];
    const mock = createJupiterMock({ now: clock.now, tokens });
    const client = new JupiterClient({ fetchImpl: mock.fetchImpl, now: clock.now, sleep: clock.sleep, ratePerSec: 100, burst: 100, retries: 0 });
    const warns: string[] = [];
    const specs = await resolveFixedTokens(client, ["SOL", "JUP", "cbBTC", "WBTC", "WETH", "JTO", "PYTH", "RAY", "BONK"], (m) => void warns.push(m));
    const by = new Map(specs.map((s) => [s.symbol, s]));
    for (const sym of ["SOL", "JUP", "cbBTC", "WBTC", "WETH", "JTO", "PYTH", "RAY"]) {
      expect(by.get(sym)).toMatchObject({ mint: mintOf(sym), assetClass: "crypto", source: "fixed" });
    }
    expect(by.get("BONK")?.assetClass).toBe("meme");
    // 応答に無い銘柄は既知の decimals (要確認の値)
    expect([by.get("cbBTC")?.decimals, by.get("WBTC")?.decimals, by.get("PYTH")?.decimals, by.get("RAY")?.decimals]).toEqual([8, 8, 6, 6]);
    expect(by.get("WETH")?.decimals).toBe(8);
    // 別名 (BTC → cbBTC、ETH → WETH) も既定の一覧で解決する (検索に回さない = なりすましを拾わない)
    const alias = await resolveFixedTokens(client, ["BTC", "ETH"], () => undefined);
    expect(alias.map((s) => [s.symbol, s.mint])).toEqual([["cbBTC", mintOf("cbBTC")], ["WETH", mintOf("WETH")]]);
  });
});

describe("なりすまし (主要銘柄の名前を名乗る別のトークン)", () => {
  it("正規化 (先頭の $ を除き大文字) で主要銘柄の symbol・別名と完全一致し、mint が違えば impersonation", () => {
    expect(normalizeTokenSymbol(" $btc ")).toBe("BTC");
    for (const s of ["BTC", "$BTC", "btc", "ETH", "SOL", "$sol", "JUP", "USDC", "USDT", "cbBTC", "CBBTC", "WBTC", "WETH", "JTO", "PYTH", "RAY"]) {
      expect(isImpersonation(FAKE_BTC, s)).toBe(true);
      expect(codes(good(FAKE_BTC, s))).toEqual(["impersonation"]);
    }
    // 完全一致だけ (前後に文字を足した名前・先頭の W / cb を外した比較はしない)
    for (const s of ["BTC2", "XBTC", "SOLANA", "BONK", undefined]) expect(isImpersonation(FAKE_BTC, s)).toBe(false);
    // 本物の mint は対象外 (主要銘柄として excluded)。別名の表示名 (WETH の "ETH") も本物
    expect(isImpersonation(mintOf("WETH"), "ETH")).toBe(false);
    expect(codes(good(mintOf("WETH"), "ETH"))).toEqual(["excluded"]);
    expect(codes(good(mintOf("cbBTC"), "BTC"))).toEqual(["excluded"]);
    expect(REJECT_CODE_LABELS.impersonation).toBe("主要銘柄の名前を名乗る別のトークン");
  });

  function setup(o: { trending: () => MockToken[]; held?: string[]; store?: MemoryStore }) {
    const clock = fakeClock(T0);
    const mock = createJupiterMock({ now: clock.now, trending: o.trending, tokens: [{ mint: SOL, symbol: "SOL", decimals: 9, price: 150, liquidity: 5e7 }] });
    const client = new JupiterClient({ fetchImpl: mock.fetchImpl, now: clock.now, sleep: clock.sleep, ratePerSec: 100, burst: 100, retries: 0 });
    const feed = new JupiterFeed({ client, now: clock.now });
    const store = o.store ?? new MemoryStore();
    const watched: Instrument[] = [];
    const held = new Set(o.held ?? []);
    const mk = async () => {
      const fixed = await resolveFixedTokens(client, ["SOL"], () => undefined);
      return new JupiterWatchManager({
        client, feed, store, mode: "paper", settings: jupiterSettingsFromEnv(loadConfig({}).env), fixed, now: clock.now,
        onAdd: (i) => void watched.push(i),
        onRemove: (s) => !held.has(s),
        keepSymbols: () => [...held],
      });
    };
    return { clock, feed, store, watched, mk };
  }

  it("自動探索: BTC を名乗る別の mint は選別で落ち、監視に加えない (監査ログの集計に impersonation)", async () => {
    const fake: MockToken = { mint: FAKE_BTC, symbol: "BTC", decimals: 8, price: 0.01, liquidity: 900_000 };
    const real: MockToken = { mint: MEMEA, symbol: "SDOG", decimals: 5, price: 0.001, liquidity: 900_000 };
    const { mk, store, watched } = setup({ trending: () => [fake, real] });
    const w = await mk();
    w.restore();
    const r = await w.run();
    expect(r?.added).toEqual(["SDOG/USDC"]);
    expect(watched.map((i) => i.symbol)).toEqual(["SDOG/USDC"]);
    const disc = store.listAudit({ type: "jupiter.discovery" })[0].data as { rejectedByCode: Record<string, number>; rejected: { symbol: string; reasons: string[] }[] };
    expect(disc.rejectedByCode.impersonation).toBe(1);
    expect(disc.rejected.find((x) => x.symbol === "BTC")?.reasons[0]).toMatch(/主要銘柄の名前を名乗る別のトークン/);
  });

  it("監視中のなりすまし (更新前に自動追加・保有中): 起動時から新規エントリーを止め (screen_failed)、建玉のある銘柄は外さない", async () => {
    const store = new MemoryStore();
    const saved: PersistedWatch = {
      updatedAt: T0 - H,
      entries: [{ mint: FAKE_BTC, symbol: "BTC", source: "discovered", decimals: 8, instSymbol: "BTC/USDC", addedAt: T0 - 2 * H, lastSeenAt: T0 - H, expiresAt: T0 + 5 * H }],
    };
    store.kvSet(jupiterWatchKey("paper"), saved);
    const { mk, feed, clock } = setup({ trending: () => [], held: ["BTC/USDC"], store });
    const w = await mk();
    const insts = w.restore();
    expect(insts.map((i) => [i.symbol, i.assetClass])).toContainEqual(["BTC/USDC", "meme"]);
    expect(feed.entryBlock("BTC/USDC")).toMatch(/主要銘柄の名前を名乗る別のトークン/);
    const audits = store.listAudit({ type: "jupiter.watch_screen_failed" });
    expect(audits).toHaveLength(1);
    expect(audits[0].data).toMatchObject({ mint: FAKE_BTC, codes: ["impersonation"] });
    expect(store.kvGet<PersistedWatch>(jupiterWatchKey("paper"))!.entries.find((e) => e.mint === FAKE_BTC)?.screenBlock?.codes).toEqual(["impersonation"]);
    // 探索 (トークン情報なし) でも止めたまま。期限切れでも保有中なので外さない
    clock.advance(6 * H);
    const r = await w.run();
    expect(r?.screenFailed).toEqual(["BTC/USDC"]);
    expect(r?.removed).toEqual([]);
    expect(feed.entryBlock("BTC/USDC")).toMatch(/主要銘柄の名前/);
    // 監査ログは理由の組が変わったときだけ
    expect(store.listAudit({ type: "jupiter.watch_screen_failed" })).toHaveLength(1);
    // 再起動しても止めたまま (監査ログは増やさない)
    const again = setup({ trending: () => [], held: ["BTC/USDC"], store });
    const w2 = await again.mk();
    w2.restore();
    expect(again.feed.entryBlock("BTC/USDC")).toMatch(/主要銘柄の名前/);
    expect(store.listAudit({ type: "jupiter.watch_screen_failed" })).toHaveLength(1);
  });

  it("監視中のなりすまし: トークン情報があっても (流動性などの条件を満たしても) 止める", async () => {
    const store = new MemoryStore();
    store.kvSet(jupiterWatchKey("paper"), {
      updatedAt: T0, entries: [{ mint: FAKE_BTC, symbol: "BTC", source: "discovered", decimals: 8, instSymbol: "BTC/USDC", addedAt: T0, lastSeenAt: T0, expiresAt: T0 + 5 * H }],
    } satisfies PersistedWatch);
    const fake: MockToken = { mint: FAKE_BTC, symbol: "BTC", decimals: 8, price: 0.01, liquidity: 900_000 };
    const { mk, feed } = setup({ trending: () => [fake], held: ["BTC/USDC"], store });
    const w = await mk();
    w.restore();
    const r = await w.run();
    expect(r?.screenFailed).toEqual(["BTC/USDC"]);
    expect(feed.entryBlock("BTC/USDC")).toMatch(/主要銘柄の名前/);
  });
});

describe("既定から外した主要銘柄 (例 JTO) を保有したまま再起動", () => {
  /** 同じ store・時計で「再起動」(新しい feed・manager) できる環境。tokens は固定の銘柄 (JUPITER_TOKENS) */
  function world(o: { trending?: () => MockToken[]; discovery?: boolean } = {}) {
    const clock = fakeClock(T0);
    const mock = createJupiterMock({
      now: clock.now, trending: o.trending ?? (() => []),
      tokens: [{ mint: SOL, symbol: "SOL", decimals: 9, price: 150, liquidity: 5e7 }, { mint: mintOf("JTO"), symbol: "JTO", decimals: 9, price: 2, liquidity: 5e6 }],
    });
    const store = new MemoryStore();
    const held = new Set<string>();
    const boot = async (tokens: string[]) => {
      const client = new JupiterClient({ fetchImpl: mock.fetchImpl, now: clock.now, sleep: clock.sleep, ratePerSec: 100, burst: 100, retries: 0 });
      const feed = new JupiterFeed({ client, now: clock.now });
      const fixed = await resolveFixedTokens(client, tokens, () => undefined);
      const w = new JupiterWatchManager({
        client, feed, store, mode: "paper", settings: { ...jupiterSettingsFromEnv(loadConfig({}).env), ...(o.discovery !== undefined ? { discovery: o.discovery } : {}) }, fixed, now: clock.now,
        onAdd: () => undefined, onRemove: (s) => !held.has(s), keepSymbols: () => [...held],
      });
      return { feed, w };
    };
    return { clock, store, held, boot };
  }
  const jtoEntry = (store: MemoryStore) => store.kvGet<PersistedWatch>(jupiterWatchKey("paper"))!.entries.find((e) => e.mint === mintOf("JTO"));

  it("固定の一覧から外れても同じシンボル・資産クラス (crypto) で戻し、保有中は外さない。決済した後の探索で外す", async () => {
    const { clock, store, held, boot } = world();
    // 以前の既定 (JTO を固定で監視) で起動して JTO を保有
    const b1 = await boot(["SOL", "JTO"]);
    expect(b1.w.restore().map((i) => [i.symbol, i.assetClass])).toEqual([["SOL/USDC", "crypto"], ["JTO/USDC", "crypto"]]);
    held.add("JTO/USDC");
    // 新しい既定 (JTO なし) で再起動: 保有中の JTO は crypto のまま戻る (meme にしない)
    const b2 = await boot(["SOL"]);
    expect(b2.w.restore().map((i) => [i.symbol, i.assetClass])).toEqual([["JTO/USDC", "crypto"], ["SOL/USDC", "crypto"]]);
    expect(b2.feed.instrumentOf(mintOf("JTO"))?.assetClass).toBe("crypto");
    // 一覧に残す (自動追加と同じ扱い・期限切れ。資産クラスを保存する)
    expect(jtoEntry(store)).toMatchObject({ source: "discovered", instSymbol: "JTO/USDC", assetClass: "crypto", decimals: 9 });
    expect(b2.w.list().map((e) => e.mint)).toContain(mintOf("JTO"));
    // 保有中は探索で外さない
    clock.advance(H);
    expect((await b2.w.run())?.removed).toEqual([]);
    expect(b2.feed.instrumentOf(mintOf("JTO"))?.symbol).toBe("JTO/USDC");
    // もう一度再起動しても crypto のまま (保存した資産クラス)
    const b3 = await boot(["SOL"]);
    expect(b3.w.restore().map((i) => [i.symbol, i.assetClass])).toContainEqual(["JTO/USDC", "crypto"]);
    // 決済した後の探索で外す
    held.delete("JTO/USDC");
    clock.advance(H);
    expect((await b3.w.run())?.removed).toEqual(["JTO/USDC"]);
    expect(b3.feed.instrumentOf(mintOf("JTO"))).toBeUndefined();
    expect(jtoEntry(store)).toBeUndefined();
    // 保有していなければ、外した銘柄は再起動で戻さない
    const b4 = await boot(["SOL"]);
    expect(b4.w.restore().map((i) => i.symbol)).toEqual(["SOL/USDC"]);
  });

  it("保有していない外した銘柄は再起動で戻さない", async () => {
    const { boot } = world();
    (await boot(["SOL", "JTO"])).w.restore();
    const b2 = await boot(["SOL"]);
    expect(b2.w.restore().map((i) => i.symbol)).toEqual(["SOL/USDC"]);
    expect(b2.w.list().map((e) => e.mint)).toEqual([SOL]);
  });
  const DROPPED = /固定の一覧 \(JUPITER_TOKENS\) から外した銘柄のため新規エントリーしません/;

  it("外した銘柄は新規エントリーを止める (dropped_fixed を kv に保存)。建玉の管理は続け、選別に合格しても解除しない", async () => {
    // JTO が探索の上位にあり、トークン情報が選別の条件をすべて満たす状況 (除外の一覧 (主要銘柄) は監視中の選別し直しでは見ないので、
    // 選別し直すと合格 = 止めるのを解除してしまう)
    const jto: MockToken = { mint: mintOf("JTO"), symbol: "JTO", decimals: 9, price: 2, liquidity: 5e6 };
    const { clock, store, held, boot } = world({ trending: () => [jto] });
    (await boot(["SOL", "JTO"])).w.restore();
    held.add("JTO/USDC");
    const b2 = await boot(["SOL"]);
    b2.w.restore();
    expect(b2.feed.entryBlock("JTO/USDC")).toMatch(DROPPED);
    expect(b2.feed.entryBlock("SOL/USDC")).toBeUndefined();
    expect(jtoEntry(store)?.screenBlock).toEqual({ codes: ["dropped_fixed"], reason: expect.stringMatching(DROPPED) });
    // 建玉の管理: 監視 (気配) は続く
    expect((await b2.feed.fetchQuote("JTO/USDC")).bid).toBeGreaterThan(0);
    // 探索: 選別し直さず止めたまま (解除の監査ログも出さない)・保有中は外さない
    clock.advance(H);
    const r = await b2.w.run();
    expect(r?.removed).toEqual([]);
    expect(b2.feed.entryBlock("JTO/USDC")).toMatch(DROPPED);
    expect(store.listAudit({ type: "jupiter.watch_screen_ok" })).toHaveLength(0);
    expect(jtoEntry(store)?.screenBlock?.codes).toEqual(["dropped_fixed"]);
    // 再起動しても止めたまま (保存した screenBlock)
    const b3 = await boot(["SOL"]);
    expect(b3.w.restore().map((i) => [i.symbol, i.assetClass])).toContainEqual(["JTO/USDC", "crypto"]);
    expect(b3.feed.entryBlock("JTO/USDC")).toMatch(DROPPED);
    // 決済した後の探索で外す (主要銘柄は探索の除外の一覧にあるので、上位にあっても自動追加では戻らない)
    held.delete("JTO/USDC");
    clock.advance(H);
    expect((await b3.w.run())?.removed).toEqual(["JTO/USDC"]);
    expect(b3.feed.instrumentOf(mintOf("JTO"))).toBeUndefined();
    expect(jtoEntry(store)).toBeUndefined();
  });

  it("探索が無効: 決済した後も監視に残るが、新規エントリーは止めたまま", async () => {
    const { clock, held, boot } = world({ discovery: false });
    (await boot(["SOL", "JTO"])).w.restore();
    held.add("JTO/USDC");
    const b2 = await boot(["SOL"]);
    b2.w.restore();
    expect(b2.feed.entryBlock("JTO/USDC")).toMatch(DROPPED);
    held.delete("JTO/USDC");
    clock.advance(H);
    // 探索の定期の処理は登録されない (setup) ので監視に残る。止めたまま
    expect(b2.feed.instrumentOf(mintOf("JTO"))?.symbol).toBe("JTO/USDC");
    expect(b2.feed.entryBlock("JTO/USDC")).toMatch(DROPPED);
    // 探索を呼べば (期限切れ・保有なしなので) 外す
    expect((await b2.w.run())?.removed).toEqual(["JTO/USDC"]);
    expect(b2.feed.instrumentOf(mintOf("JTO"))).toBeUndefined();
  });

  it("JUPITER_TOKENS に戻せば通常の固定の銘柄に戻り、止めない (保有中でも)", async () => {
    const { store, held, boot } = world();
    (await boot(["SOL", "JTO"])).w.restore();
    held.add("JTO/USDC");
    const b2 = await boot(["SOL"]);
    b2.w.restore();
    expect(b2.feed.entryBlock("JTO/USDC")).toMatch(DROPPED);
    // JTO を戻して再起動
    const b3 = await boot(["SOL", "JTO"]);
    expect(b3.w.restore().map((i) => [i.symbol, i.assetClass])).toContainEqual(["JTO/USDC", "crypto"]);
    expect(b3.feed.entryBlock("JTO/USDC")).toBeUndefined();
    expect(jtoEntry(store)).toMatchObject({ source: "fixed" });
    expect(jtoEntry(store)?.screenBlock).toBeUndefined();
    expect(b3.w.list().filter((e) => e.mint === mintOf("JTO"))).toHaveLength(1);
    await b3.w.run();
    expect(b3.feed.entryBlock("JTO/USDC")).toBeUndefined();
  });

  it("assetClass の無い古い自動追加の項目の主要銘柄は crypto で戻す (自動追加のミームは従来どおり meme)", async () => {
    const { store, held, boot } = world();
    store.kvSet(jupiterWatchKey("paper"), {
      updatedAt: T0 - H,
      entries: [
        { mint: mintOf("JTO"), symbol: "JTO", source: "discovered", decimals: 9, instSymbol: "JTO/USDC", addedAt: T0 - 2 * H, lastSeenAt: T0 - H, expiresAt: T0 - H },
        { mint: MEMEA, symbol: "MEMEA", source: "discovered", decimals: 6, instSymbol: "MEMEA/USDC", addedAt: T0 - 2 * H, lastSeenAt: T0 - H, expiresAt: T0 + 5 * H },
      ],
    } satisfies PersistedWatch);
    held.add("JTO/USDC");
    const b = await boot(["SOL"]);
    const insts = b.w.restore().map((i) => [i.symbol, i.assetClass]);
    expect(insts).toContainEqual(["JTO/USDC", "crypto"]);
    expect(insts).toContainEqual(["MEMEA/USDC", "meme"]);
    expect(b.feed.instrumentOf(mintOf("JTO"))?.assetClass).toBe("crypto");
  });

  it("paper のスナップショットだけから戻した外した主要銘柄 (kv の項目なし) は crypto・新規エントリーを止め・管理は続ける", async () => {
    const { store, held, boot } = world();
    held.add("JTO/USDC");
    const b = await boot(["SOL"]);
    // kv に一覧が無い (instSymbol・decimals の保存なし)。スナップショットの銘柄定義だけ
    expect(store.kvGet(jupiterWatchKey("paper"))).toBeUndefined();
    const insts = b.w.restore([{ mint: mintOf("JTO"), symbol: "JTO", decimals: 9, assetClass: "crypto", source: "discovered", instSymbol: "JTO/USDC" }]);
    expect(insts.map((i) => [i.symbol, i.assetClass])).toEqual([["JTO/USDC", "crypto"], ["SOL/USDC", "crypto"]]);
    expect(b.feed.entryBlock("JTO/USDC")).toMatch(DROPPED);
    expect(jtoEntry(store)).toMatchObject({ source: "discovered", assetClass: "crypto", decimals: 9, instSymbol: "JTO/USDC", screenBlock: { codes: ["dropped_fixed"] } });
    expect((await b.feed.fetchQuote("JTO/USDC")).bid).toBeGreaterThan(0);
    // 保有中は探索で外さず、止めたまま
    expect((await b.w.run())?.removed).toEqual([]);
    expect(b.feed.entryBlock("JTO/USDC")).toMatch(DROPPED);
    // スナップショットのミーム (主要銘柄でない) は止めない (従来どおり)
    const m = world();
    m.held.add("MEMEA/USDC");
    const bm = await m.boot(["SOL"]);
    bm.w.restore([{ mint: MEMEA, symbol: "MEMEA", decimals: 6, assetClass: "meme", source: "discovered", instSymbol: "MEMEA/USDC" }]);
    expect(bm.feed.entryBlock("MEMEA/USDC")).toBeUndefined();
  });
});
