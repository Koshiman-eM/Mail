/**
 * trader (暗号資産のボット) の設定: コアの設定 (src/core/config.ts の defineAppConfig) に、このアプリの環境変数
 * (取引先 VENUES・監視銘柄 WATCHLIST・ccxt・Jupiter・GeckoTerminal・CryptoPanic) を足す。
 * 使う資産クラスは crypto・meme。実弾の二重ロック・リスク上限などのコアの環境変数はここで定義しない (再定義すると例外)。
 */
import { defineAppConfig, envHelpers, type AppConfig as CoreAppConfig, type CoreEnv } from "@trading/core/core/config";
import { isObserveOnly, parseObserveOnly } from "@trading/core/strategies/observeOnly";

export * from "@trading/core/core/config";

const { bool, checkedNum, optRanged, ranged, str } = envHelpers;

const TRADER_SHAPE = {
  /**
   * 使う取引先 (カンマ区切り): jupiter (既定。Solana の DEX アグリゲーター)、synthetic、ccxt。いずれも相場の取得と paper 用
   * (live の発注先は未対応。TRADING_MODE=live では起動しない)。ccxt・synthetic は paper・バックテスト用に残す。
   * 廃止した gmo / oanda / alpaca / dex は起動時に警告して無視する (src/engine/setup.ts の parseVenues)
   */
  VENUES: str("jupiter"),
  /** 監視銘柄 (カンマ区切り、"venue|symbol|assetClass")。空なら既定のデモ銘柄 */
  WATCHLIST: str(),
  // 暗号資産取引所 (ccxt。相場の取得と paper 用で、発注はしない)
  CCXT_EXCHANGE: str("bitbank"),
  // Jupiter (Solana。src/market/jupiter/・src/market/feeds/jupiter.ts。相場の取得と paper 用で、スワップは実行しない)
  /** API キー (任意)。あればキーありの既定の上限 (1 回/秒) で呼ぶ。表示・ログには出さない */
  JUPITER_API_KEY: str(),
  /** 1 秒あたりの呼び出しの上限 (空 = キーなし 0.5 / キーあり 1)。プランに合わせて変える */
  JUPITER_RPS: optRanged("JUPITER_RPS", 0.05, 50),
  /**
   * 価格 (Price V3) の取得間隔 (ミリ秒、1000〜15000、既定 2500)。監視中の全 mint を 50 件ずつ一括で取る。
   * API の上限 (JUPITER_RPS。キーなし 0.5 回/秒) の 80% を超える間隔は自動で伸ばす (キーなしの 1 回なら 2500 が下限)。
   * 上限はエンジンの気配の古さの上限 (30 秒) の半分 (それより長いと取得の合間に気配が古くなり、新規エントリーが止まる)
   */
  JUPITER_POLL_MS: checkedNum(
    "JUPITER_POLL_MS", 2_500, (x) => Number.isInteger(x) && x >= 1_000 && x <= 15_000,
    "1000 以上 15000 以下のミリ秒の整数で指定してください (気配の古さの上限 30 秒の半分以下。それより長いと取得の合間に気配が古くなり新規エントリーが止まります)",
  ),
  /** GeckoTerminal (過去の足・出来高) の 1 分あたりの呼び出しの上限 (1〜30、既定 10) */
  GECKO_CALLS_PER_MIN: ranged("GECKO_CALLS_PER_MIN", 10, 1, 30),
  /**
   * 固定の監視銘柄 (カンマ区切り。mint のアドレスか symbol。symbol は tokens/v2/search で mint を引く)。
   * 主要銘柄 (SOL・JUP・cbBTC・WBTC・WETH・JTO・PYTH・RAY。src/market/jupiter/discovery.ts の MAJOR_TOKENS) は資産クラス crypto、
   * それ以外は meme。既定 SOL,JUP,cbBTC,WETH,BONK,WIF,POPCAT,MEW (src/engine/jupiterWatch.ts の DEFAULT_JUPITER_TOKENS と同じ)。
   * 2026-12 に WBTC (cbBTC と同じ BTC)・JTO・PYTH・RAY (trend_4h が儲からなかった・mint が未照合) を既定から外した (書けば監視する)。
   * 外した銘柄の保有中の建玉は再起動後も管理・決済を続ける (src/engine/jupiterWatch.ts の restore)
   */
  JUPITER_TOKENS: str("SOL,JUP,cbBTC,WETH,BONK,WIF,POPCAT,MEW"),
  /** ミームコインの自動探索 (toptrending / toporganicscore の 1h → 選別 → 監視銘柄に期限つきで追加。既定 true) */
  JUPITER_DISCOVERY: bool("JUPITER_DISCOVERY", true),
  /** 自動探索の間隔 (分、5〜1440、既定 20) */
  JUPITER_DISCOVERY_MINUTES: ranged("JUPITER_DISCOVERY_MINUTES", 20, 5, 1440),
  /** 自動追加した銘柄の期限 (最後に選別に合格してから。時間、1〜168、既定 6) */
  JUPITER_DISCOVERY_TTL_HOURS: ranged("JUPITER_DISCOVERY_TTL_HOURS", 6, 1, 168),
  /** 自動追加の最大件数 (0〜50。空 = 選別の既定 10) */
  JUPITER_DISCOVERY_MAX_TOKENS: optRanged("JUPITER_DISCOVERY_MAX_TOKENS", 0, 50, true),
  /** 選別: 最低の流動性 (USD。空 = 既定 250000) */
  JUPITER_DISCOVERY_MIN_LIQUIDITY_USD: optRanged("JUPITER_DISCOVERY_MIN_LIQUIDITY_USD", 0, 1e12),
  /** 選別: 最低の保有者数 (空 = 既定 2000) */
  JUPITER_DISCOVERY_MIN_HOLDERS: optRanged("JUPITER_DISCOVERY_MIN_HOLDERS", 0, 1e9, true),
  /** 選別: 最初のプールができてからの最低の日数 (空 = 既定 3) */
  JUPITER_DISCOVERY_MIN_AGE_DAYS: optRanged("JUPITER_DISCOVERY_MIN_AGE_DAYS", 0, 3650),
  /** 選別: 最低の organicScore (0〜100。空 = 既定 60) */
  JUPITER_DISCOVERY_MIN_ORGANIC_SCORE: optRanged("JUPITER_DISCOVERY_MIN_ORGANIC_SCORE", 0, 100),
  /** 選別: 上位保有者の比率の上限 (%、0〜100。空 = 既定 35) */
  JUPITER_DISCOVERY_MAX_TOP_HOLDERS_PCT: optRanged("JUPITER_DISCOVERY_MAX_TOP_HOLDERS_PCT", 0, 100),
  /** 選別: 検証済み (isVerified) だけ (既定 false) */
  JUPITER_DISCOVERY_VERIFIED_ONLY: bool("JUPITER_DISCOVERY_VERIFIED_ONLY", false),
  /** 1 回の取引 (スワップ) ごとの Solana のネットワーク手数料 (USD、0〜5、既定 0.02)。paper の約定とコストの見積もりに入れる */
  JUPITER_NETWORK_FEE_USD: ranged("JUPITER_NETWORK_FEE_USD", 0.02, 0, 5),
  /** 気配 (仮の買い・売り気配) とコストの見積もりに使う代表的な約定代金 (USD、1〜100000、既定 50) */
  JUPITER_QUOTE_SIZE_USD: ranged("JUPITER_QUOTE_SIZE_USD", 50, 1, 100_000),
  /** 最小の約定代金 (USD、0〜100000、既定 5) */
  JUPITER_MIN_NOTIONAL_USD: ranged("JUPITER_MIN_NOTIONAL_USD", 5, 0, 100_000),
  // 情報収集 (暗号資産のニュース)
  CRYPTOPANIC_TOKEN: str(),
};

/**
 * trader の観測専用 (OBSERVE_ONLY_STRATEGIES) の既定: trend_4h 以外の全戦略 (2026-12。新規エントリーは trend_4h だけ)。
 * 根拠は CLAUDE.md の「現在の方針 (2026-12)」: 実データ (OKX の足・Jupiter のコスト・BTC/ETH/SOL/JUP・180 日) で
 * 1m〜1h の戦略はどの決済規則でも負け (例 short_ema_trend −245.6R・PF 0.57)、trend_4h だけが勝った (+28.4R・PF 1.64。1000 日でも +42.1R)。
 * 観測専用でも仮想トレードは記録し続ける (学習データは貯まり続け、仮想トレードの成績が良ければ戻せる)。
 * 戦略を足したら必ずここに入れるか外すかを決める (試験が登録戦略 − trend_4h との一致を確かめる。新しく使う戦略は観測専用から始める)。
 * コアの既定 (DEFAULT_OBSERVE_ONLY_STRATEGIES) は FX・株式のボットと共有なので変えない (この根拠は Jupiter の暗号資産に固有)。
 * .env で OBSERVE_ONLY_STRATEGIES を書けばその値 (空文字を明示すれば観測専用なし)
 */
export const TRADER_DEFAULT_OBSERVE_ONLY = [
  "scalp_obi",
  "scalp_vwap_revert",
  "scalp_momentum_burst",
  "scalp_micro",
  "scalp_rebound",
  "scalp_pullback",
  "pullback_5m",
  "pullback_15m",
  "short_ema_trend",
  "short_rsi_revert",
  "short_breakout",
  "mid_trend_follow",
  // 新しい候補 (研究の検証は通ったが、運用の仮想トレードで確かめるまで観測専用。CLAUDE.md の「新しい戦略の候補 (観測専用)」)
  "trend_4h_filter",
  "momentum_1d",
].join(",");

const definition = defineAppConfig({
  assetClasses: ["crypto", "meme"],
  shape: TRADER_SHAPE,
  defaults: { OBSERVE_ONLY_STRATEGIES: TRADER_DEFAULT_OBSERVE_ONLY },
});

/** trader が使う資産クラス (crypto・meme) */
export const TRADER_ASSET_CLASSES = definition.assetClasses;
/** trader の環境変数 (コア + アプリ) */
export type Env = CoreEnv & { [K in keyof typeof TRADER_SHAPE]: ReturnType<(typeof TRADER_SHAPE)[K]["parse"]> };
export type AppConfig = CoreAppConfig<Env>;

export function loadConfig(source: Record<string, string | undefined> = process.env): AppConfig {
  return definition.loadConfig(source) as AppConfig;
}


/**
 * 廃止した環境変数 (読まない)。.env に残っていても起動は止めず、status と run の起動時に知らせるだけ。
 * GMO_*: GMOコインの取引先 (廃止)。MAX_EXPOSURE_FX / MAX_EXPOSURE_STOCK: FX・株式の資産クラス (このアプリでは使わない)
 */
const REMOVED_ENV_PREFIXES = ["GMO_"] as const;
const REMOVED_ENV_KEYS: readonly string[] = definition.unusedClassEnvKeys;

/** 値の入った廃止した環境変数があれば警告文を返す (値は表示しない) */
export function removedEnvWarnings(source: Record<string, string | undefined>): string[] {
  const keys = Object.keys(source)
    .filter((k) => (source[k] ?? "").trim() !== "")
    .filter((k) => REMOVED_ENV_PREFIXES.some((p) => k.startsWith(p)) || REMOVED_ENV_KEYS.includes(k))
    .sort();
  return keys.length ? [`.env の ${keys.join(", ")} は廃止した設定のため読みません (GMOコイン・FX・株式は廃止。.env から外してください)`] : [];
}

/**
 * 2026-12 の方針の前の既定 (以前の .env.example の値)。.env にこの値のまま残っていれば知らせる (legacyDefaultWarnings)。
 * OBSERVE_ONLY_STRATEGIES は 2 世代: 直前の既定と、それより前の既定 (long_momentum を廃止する前。long_momentum は起動時に警告して無視する)
 */
const LEGACY_OBSERVE_ONLY_DEFAULTS: readonly string[] = [
  "scalp_rebound,short_ema_trend:meme,mid_trend_follow",
  "scalp_rebound,mid_trend_follow,long_momentum",
];
const LEGACY_JUPITER_TOKENS_DEFAULT = "SOL,JUP,cbBTC,WBTC,WETH,JTO,PYTH,RAY,BONK,WIF,POPCAT,MEW";
const listKey = (v: string, caseInsensitive = false) =>
  [...new Set(v.split(",").map((x) => (caseInsensitive ? x.trim().toUpperCase() : x.trim())).filter(Boolean))].sort().join(",");

/**
 * .env の OBSERVE_ONLY_STRATEGIES・JUPITER_TOKENS が以前の既定 (以前の .env.example の値) のままなら知らせる (値は既定なので表示してよい)。
 * 書いてあれば .env の値が優先されるため、新しい既定 (trend_4h だけ取引・主要銘柄は SOL・JUP・cbBTC・WETH) にならない。
 * 一覧の順序・重複・前後の空白は無視し、JUPITER_TOKENS は大文字・小文字も無視して比べる (symbol の解決が大文字・小文字を区別しないため)。
 * status と run の起動時に出す (起動は止めない。意図して残すならそのままでよい)
 */
export function legacyDefaultWarnings(source: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  const v = (k: string) => source[k];
  const oo = v("OBSERVE_ONLY_STRATEGIES");
  const legacyOo = oo !== undefined ? LEGACY_OBSERVE_ONLY_DEFAULTS.find((d) => listKey(oo) === listKey(d)) : undefined;
  if (legacyOo !== undefined) {
    out.push(
      `.env の OBSERVE_ONLY_STRATEGIES が以前の既定 (${legacyOo}) のままです。` +
        "このままではスキャルピング・短期の戦略も発注します。2026-12 からの既定 (trend_4h だけ取引し、ほかは観測専用) にするなら .env からこの行を消してください",
    );
  }
  if (v("JUPITER_TOKENS") !== undefined && listKey(v("JUPITER_TOKENS")!, true) === listKey(LEGACY_JUPITER_TOKENS_DEFAULT, true)) {
    out.push(
      ".env の JUPITER_TOKENS が以前の既定 (WBTC・JTO・PYTH・RAY を含む) のままです。" +
        "2026-12 からの既定 (主要銘柄は SOL・JUP・cbBTC・WETH) にするなら .env からこの行を消してください",
    );
  }
  return out;
}

/** 新しく足した候補の戦略 (観測専用から始める)。.env の OBSERVE_ONLY_STRATEGIES に無ければ知らせる (newObserveOnlyCandidateWarnings) */
const NEW_OBSERVE_ONLY_CANDIDATES: readonly string[] = ["trend_4h_filter", "momentum_1d"];

/**
 * .env で OBSERVE_ONLY_STRATEGIES を明示していて、新しい候補 (trend_4h_filter・momentum_1d) が観測専用になっていなければ知らせる。
 * そのままでは候補が paper で発注し、同じ銘柄の trend_4h の新規エントリーを最大 365 日ふさぎうる。
 * 一覧の解釈はエンジンと同じ (カンマ区切り・前後の空白は無視・parseObserveOnly)。`<id>:<class>` は trader のすべての資産クラス
 * (crypto・meme) を覆うときだけ観測専用とみなす (`momentum_1d:meme` だけなら crypto は発注するので知らせる)。
 * 未設定 (既定を使う)・空文字 (観測専用を意図して無くした) なら知らせない。status と run の起動時に出す (起動は止めない)
 */
export function newObserveOnlyCandidateWarnings(source: Record<string, string | undefined>): string[] {
  const raw = source.OBSERVE_ONLY_STRATEGIES;
  if (raw === undefined || raw.trim() === "") return [];
  const entries = [...new Set(raw.split(",").map((x) => x.trim()).filter(Boolean))];
  const rules = parseObserveOnly(entries, TRADER_ASSET_CLASSES);
  const missing = NEW_OBSERVE_ONLY_CANDIDATES.filter((id) => !TRADER_ASSET_CLASSES.every((c) => isObserveOnly(rules, id, c)));
  if (missing.length === 0) return [];
  return [
    `.env の OBSERVE_ONLY_STRATEGIES に新しい候補の戦略 ${missing.join(", ")} が (すべての資産クラスで) 入っていません。` +
      "新しい候補は観測専用から始める戦略で、このままでは paper で発注し、同じ銘柄の trend_4h の新規エントリーを長くふさぐことがあります。" +
      `観測専用にするなら OBSERVE_ONLY_STRATEGIES に ${missing.join(",")} を足すか、.env からこの行を消して既定を使ってください`,
  ];
}
