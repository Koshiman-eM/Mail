/** 廃止した GMOコイン・FX・株式の古い設定と、live の発注先が無いときの CLI の挙動 (ネットに出ない) */
import { afterEach, describe, expect, it, vi } from "vitest";
import { configCompatWarnings, main } from "../src/cli";
import { legacyDefaultWarnings, LIVE_CONFIRM_PHRASE, loadConfig, newObserveOnlyCandidateWarnings, TRADER_DEFAULT_OBSERVE_ONLY } from "../src/appConfig";

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) }, out, err };
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("CLI: 廃止した設定の互換", () => {
  it("status の警告: 廃止した取引先・資産クラス・環境変数を知らせる (値は出さない)", () => {
    const env = {
      VENUES: "gmo", WATCHLIST: "gmo|BTC/JPY,synthetic|USD/JPY|fx,ccxt|BTC/JPY", GMO_API_KEY: "secret-key", GMO_LEVERAGE_FEE_DAILY: "bad", MAX_EXPOSURE_STOCK: "0.6",
    };
    const w = configCompatWarnings(loadConfig(env), env).join("\n");
    expect(w).toContain("VENUES の gmo は廃止した取引先のため無視します");
    expect(w).toContain("VENUES に使える取引先が無いため ccxt (CCXT_EXCHANGE) の相場で動かします");
    expect(w).toContain('WATCHLIST の "synthetic|USD/JPY|fx" は廃止した資産クラス (fx) のため無視します');
    expect(w).toContain("WATCHLIST の gmo|BTC/JPY は廃止した取引先の銘柄のため無視します");
    expect(w).toContain(".env の GMO_API_KEY, GMO_LEVERAGE_FEE_DAILY, MAX_EXPOSURE_STOCK は廃止した設定のため読みません");
    expect(w).not.toContain("secret-key");
    expect(w).not.toContain("起動しません");
    // 今の設定だけなら警告なし
    expect(configCompatWarnings(loadConfig({ VENUES: "ccxt" }), { VENUES: "ccxt" })).toEqual([]);
  });

  it("status の注意: OBSERVE_ONLY_STRATEGIES・JUPITER_TOKENS が 2026-12 の前の既定 (以前の .env.example の値) のままなら知らせる", () => {
    const env = { VENUES: "jupiter", OBSERVE_ONLY_STRATEGIES: "scalp_rebound,short_ema_trend:meme,mid_trend_follow", JUPITER_TOKENS: "SOL,JUP,cbBTC,WBTC,WETH,JTO,PYTH,RAY,BONK,WIF,POPCAT,MEW" };
    const w = configCompatWarnings(loadConfig(env), env);
    // 以前の既定には新しい候補 (trend_4h_filter・momentum_1d) が無いので、その注意も出る (3 つ目)
    expect(w).toHaveLength(3);
    expect(w[0]).toMatch(/^注意: \.env の OBSERVE_ONLY_STRATEGIES が以前の既定 .*のままです。.*\.env からこの行を消してください/);
    expect(w[1]).toMatch(/^注意: \.env の JUPITER_TOKENS が以前の既定 .*SOL・JUP・cbBTC・WETH/);
    expect(w[2]).toMatch(/^注意: \.env の OBSERVE_ONLY_STRATEGIES に新しい候補の戦略 trend_4h_filter, momentum_1d が/);
    // 並びと空白の違いは同じ値とみなす
    expect(legacyDefaultWarnings({ OBSERVE_ONLY_STRATEGIES: " mid_trend_follow, scalp_rebound,short_ema_trend:meme" })).toHaveLength(1);
    // さらに前の既定 (long_momentum を廃止する前の .env.example の値) も知らせる (その値を文言に出す)
    const older = legacyDefaultWarnings({ OBSERVE_ONLY_STRATEGIES: "long_momentum, scalp_rebound,mid_trend_follow" });
    expect(older).toHaveLength(1);
    expect(older[0]).toContain("(scalp_rebound,mid_trend_follow,long_momentum)");
    // JUPITER_TOKENS は大文字・小文字・並び・空白の違いを同じ値とみなす
    expect(legacyDefaultWarnings({ JUPITER_TOKENS: "sol,jup,CBBTC,wbtc,weth,jto,pyth,ray,bonk,wif,popcat, mew" })).toHaveLength(1);
    expect(legacyDefaultWarnings({ JUPITER_TOKENS: "MEW,Popcat,Wif,Bonk,Ray,Pyth,Jto,Weth,Wbtc,cbbtc,Jup,Sol" })).toHaveLength(1);
    // 未設定・新しい既定・空文字・別の値なら出さない
    for (const e of [{}, { OBSERVE_ONLY_STRATEGIES: TRADER_DEFAULT_OBSERVE_ONLY }, { OBSERVE_ONLY_STRATEGIES: "" }, { OBSERVE_ONLY_STRATEGIES: "scalp_rebound" }, { JUPITER_TOKENS: "SOL,JUP" }]) {
      expect(legacyDefaultWarnings(e), JSON.stringify(e)).toEqual([]);
    }
  });

  it("status の注意: 明示した OBSERVE_ONLY_STRATEGIES に新しい候補 (trend_4h_filter・momentum_1d) が無ければ知らせる (起動は止めない)", () => {
    // 1 つ足りない
    const one = newObserveOnlyCandidateWarnings({ OBSERVE_ONLY_STRATEGIES: "scalp_rebound, trend_4h_filter" });
    expect(one).toHaveLength(1);
    expect(one[0]).toContain("新しい候補の戦略 momentum_1d が");
    expect(one[0]).not.toContain("trend_4h_filter");
    expect(one[0]).toContain("OBSERVE_ONLY_STRATEGIES に momentum_1d を足すか、.env からこの行を消して既定を使ってください");
    // 2 つとも足りない
    const both = newObserveOnlyCandidateWarnings({ OBSERVE_ONLY_STRATEGIES: "scalp_rebound" });
    expect(both).toHaveLength(1);
    expect(both[0]).toContain("trend_4h_filter, momentum_1d");
    expect(both[0]).toContain("trend_4h_filter,momentum_1d を足す");
    // 両方ある (前後の空白・重複は無視) なら出さない
    expect(newObserveOnlyCandidateWarnings({ OBSERVE_ONLY_STRATEGIES: " momentum_1d ,scalp_rebound,trend_4h_filter,momentum_1d" })).toEqual([]);
    // `:meme` だけでは crypto が発注するので知らせる
    const memeOnly = newObserveOnlyCandidateWarnings({ OBSERVE_ONLY_STRATEGIES: "trend_4h_filter,momentum_1d:meme" });
    expect(memeOnly).toHaveLength(1);
    expect(memeOnly[0]).toContain("新しい候補の戦略 momentum_1d が");
    // trader のすべての資産クラス (crypto・meme) をクラス別に覆えば観測専用とみなす
    expect(newObserveOnlyCandidateWarnings({ OBSERVE_ONLY_STRATEGIES: "trend_4h_filter,momentum_1d:crypto,momentum_1d:meme" })).toEqual([]);
    // 未設定・アプリの既定・空文字 (空白だけも) なら出さない
    for (const e of [{}, { OBSERVE_ONLY_STRATEGIES: TRADER_DEFAULT_OBSERVE_ONLY }, { OBSERVE_ONLY_STRATEGIES: "" }, { OBSERVE_ONLY_STRATEGIES: "  " }]) {
      expect(newObserveOnlyCandidateWarnings(e), JSON.stringify(e)).toEqual([]);
    }
    // status (configCompatWarnings) にも出る
    const env = { VENUES: "jupiter", OBSERVE_ONLY_STRATEGIES: "scalp_rebound" };
    expect(configCompatWarnings(loadConfig(env), env).filter((x) => x.startsWith("注意: ") && x.includes("新しい候補"))).toHaveLength(1);
  });

  it("status の警告: live (二重ロックが揃った) ならエンジンが起動しない旨を出す", () => {
    const live = { ...loadConfig({ VENUES: "ccxt" }), mode: "live" as const };
    expect(configCompatWarnings(live, {}).join("\n")).toMatch(/live の発注先は未対応です \(Jupiter の実弾は次の段階で実装予定\).*このままではエンジンが起動しません/);
  });

  it("gmo コマンドと --source gmo は廃止した旨のエラー (終了コード 2)", async () => {
    const a = io();
    expect(await main(["gmo", "check"], a.io)).toBe(2);
    expect(a.err.join("\n")).toContain("gmo コマンド (gmo check) は廃止しました");
    const b = io();
    expect(await main(["backtest", "--strategy", "all", "--source", "gmo"], b.io)).toBe(2);
    expect(b.err.join("\n")).toContain("--source gmo は廃止しました");
  });

  it("run: live なら DB・ロック・相場に触れる前に終了コード 1 で止まる (実弾の警告文は出さない)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TRADING_MODE", "live");
    vi.stubEnv("LIVE_TRADING_CONFIRM", LIVE_CONFIRM_PHRASE);
    vi.stubEnv("VENUES", "gmo");
    vi.stubEnv("DB_PATH", "/nonexistent-dir-for-test/trader.db");
    const a = io();
    expect(await main(["run"], a.io)).toBe(1);
    expect(a.out).toContain("モード: 実弾 (live)");
    expect(a.err.join("\n")).toContain("エラー: live の発注先は未対応です (Jupiter の実弾は次の段階で実装予定)。TRADING_MODE=paper にしてください");
    expect(a.err.join("\n")).not.toContain("実際の資金で発注します");
  });
});
