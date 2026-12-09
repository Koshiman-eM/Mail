/**
 * CLI: run / simulate / backtest / intel / report / resume / status / orders / paper / jupiter
 * 依存なしの簡易引数解析。表示はすべて日本語。
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { legacyDefaultWarnings, loadConfig, newObserveOnlyCandidateWarnings, removedEnvWarnings, type AppConfig } from "./appConfig";
import type { Instrument, MarketDataFeed, Store, TradeRecord } from "@trading/core/core/types";
import { isLoopbackHost, startDashboard, type DashboardServer } from "@trading/core/dashboard/server";
import {
  backtestSourceNames, backtestSourceSpec, formatBacktestRows, registerBacktestSource, runBacktestCommand, type BacktestRow, type BacktestSource,
  type BacktestSourceSpec,
} from "@trading/core/engine/backtestCommand";
import { compareFootnotes, formatCompareRows, runStructureCompare } from "@trading/core/engine/structureCompare";
import { DEFAULT_REGIME_TIMEFRAMES, runRegimeCommand } from "@trading/core/engine/regimeReport";
import { createFxConverter, quoteCurrencyOfSymbol } from "@trading/core/engine/fx";
import {
  equityStats, EXIT_REASON_LABEL, exitFxRates, exitReasonCounts, fmtNum, fmtPct, fmtSigned, fmtTime, isSimulatedShortTrade, liveExecutableTrades,
  renderLearning, renderLimitStats, renderOrderTypeTable, renderReversalTable, renderSideTable, renderStrategyTable, renderTempoTable, renderThesisTable,
  summarizeByOrderType, summarizeBySide, summarizeByStrategy, summarizeByTempo, summarizeReversal, summarizeThesis,
} from "@trading/core/engine/report";
import { readExitPlans } from "@trading/core/engine/positions";
import { activeThesisMs, formatThesisSettings, initialRiskPerUnit, thesisSettingsFromEnv } from "@trading/core/engine/thesis";
import { formatReversalSettings, reversalSettingsFromEnv } from "@trading/core/engine/reversalExit";
import { breakevenEnabled, breakevenSettingsFromEnv, formatBreakevenSettings } from "@trading/core/engine/breakeven";
import { formatRTrailSettings, rTrailEnabled, rTrailSettingsFromEnv } from "@trading/core/engine/rTrail";
import { D } from "@trading/core/core/decimal";
import {
  peekResolveRequests, PendingOrders, readLimitStats, requestResolve, RestingTakeProfits, type PendingOrder, type ResolveRequest,
} from "@trading/core/engine/orders";
import { acquireEngineLock, releaseEngineLock, startEngineLockHeartbeat, type LockOwner } from "@trading/core/engine/lock";
import {
  assertLiveSupported, buildRuntime, effectiveVenues, isRemovedVenue, parseWatchlist, resolveDbPath, syntheticDbSwitchWarning, type Runtime,
} from "./engine/setup";
import { effectiveLimitTakeProfit, limitOrdersFromEnv } from "@trading/core/engine/limitOrders";
import { formatSimulationReport, runSimulation, SIMULATION_OBSERVE_ONLY, simulationLoadConfig } from "./simulation";
import { formatTempoLine, TempoController, tempoSeedTimestamps, tempoStatusView } from "@trading/core/engine/tempo";
import { IntelService } from "@trading/core/intel/service";
import { createDefaultSources } from "./intel/defaultSources";
import type { IntelSource } from "@trading/core/intel/sources/common";
import { TradeJournal } from "@trading/core/learning/journal";
import { LearningService } from "@trading/core/learning/service";
import { CcxtFeed, ccxtExchangeIds } from "./market/feeds/ccxt";
import { BACKTEST_COST_MODELS, describeInstrumentCosts, JUPITER_BACKTEST_ASSUMED_LIQUIDITY_USD, jupiterCostInstrument, type BacktestCostModel } from "./engine/backtestCosts";
import {
  aggregateAcrossSymbols, coverageWarning, exitReasonBreakdown, formatAggregateRows, formatExitReasonRows, formatFoldRows, formatPeriod,
  type SymbolStrategyResult,
} from "@trading/core/engine/backtestValidation";
import { GeckoHistoryFeed } from "./market/feeds/geckoHistory";
import { jupiterInstrument, JUPITER_VENUE } from "./market/feeds/jupiter";
import { JupiterClient } from "./market/jupiter/client";
import { runJupiterCheck } from "./market/jupiter/check";
import { GeckoTerminalClient } from "./market/jupiter/gecko";
import { formatJupiterSettings, jupiterSettingsFromEnv, resolveFixedTokens } from "./engine/jupiterWatch";
import { UsdJpyRateSource } from "./engine/fxRate";
import { RiskManager } from "@trading/core/risk/manager";
import { requestResume } from "@trading/core/risk/resumeRequest";
import { riskOverrideLines } from "@trading/core/risk/settings";
import { createStore } from "@trading/core/storage/index";
import { ReadOnlyOverlayStore } from "@trading/core/storage/readonly";
import { ALL_STRATEGIES, configuredStrategies, getStrategy, managesOwnExit } from "@trading/core/strategies/registry";
import { structureSettingsFromEnv } from "@trading/core/structure/settings";
import { TIMEFRAME_MS, type ExitReason, type Timeframe } from "@trading/core/core/types";
import { horizonLabel, strategyLabel, strategyLabelWithId } from "@trading/core/strategies/labels";
import { formatObserveOnly, observeOnlyScope, observeOnlyWarnings, parseObserveOnly } from "@trading/core/strategies/observeOnly";
import {
  assertPaperOnly, equitySinceReset, executeWalletReset, formatWalletResetPlan, isDbBusyError, latestPaperReset, paperEngineRunning, performanceTrades,
  planWalletReset, validateResetEquity, WalletResetError,
} from "@trading/core/paper/walletReset";
import { isLearningExcludedTrade } from "@trading/core/core/types";

// ───────── 引数解析 ─────────

export interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
  positionals: string[];
}

/** `cmd --key value --key=value --flag pos` を解析する。値が "--" で始まる場合はフラグ扱い */
export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h") {
      flags.help = true;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
      continue;
    }
    positionals.push(a);
  }
  const command = positionals.shift() ?? (flags.help ? "help" : "help");
  return { command, flags, positionals };
}

export class CliError extends Error {}

/** 10 進の数値表記 (符号・小数点のみ。16 進・指数・空白・空文字は受け付けない) */
const DECIMAL_RE = /^-?(\d+(\.\d+)?|\.\d+)$/;
/** 10 進の正の数の表記 (数量・価格用) */
const POSITIVE_DECIMAL_RE = /^(\d+(\.\d+)?|\.\d+)$/;

export function numberFlag(
  flags: ParsedArgs["flags"],
  name: string,
  def: number,
  o: { min?: number; max?: number; integer?: boolean } = {},
): number {
  const v = flags[name];
  if (v === undefined) return def;
  if (typeof v !== "string" || v.trim() === "") throw new CliError(`--${name} に値を指定してください`);
  if (!DECIMAL_RE.test(v)) throw new CliError(`--${name} には 10 進の数値を指定してください (指定値: ${v})`);
  const n = Number(v);
  if (!Number.isFinite(n)) throw new CliError(`--${name} には数値を指定してください (指定値: ${String(v)})`);
  if (o.integer && !Number.isInteger(n)) throw new CliError(`--${name} には整数を指定してください`);
  if (o.min !== undefined && n < o.min) throw new CliError(`--${name} は ${o.min} 以上にしてください`);
  if (o.max !== undefined && n > o.max) throw new CliError(`--${name} は ${o.max} 以下にしてください`);
  return n;
}

export function stringFlag(flags: ParsedArgs["flags"], name: string, def: string): string {
  const v = flags[name];
  if (v === undefined) return def;
  if (typeof v !== "string" || v === "") throw new CliError(`--${name} に値を指定してください`);
  return v;
}

export interface SimulateArgs {
  days: number;
  hours: number;
  seed: number;
  db: string;
  stepMs: number;
}

export function parseSimulateArgs(flags: ParsedArgs["flags"]): SimulateArgs {
  const hours = numberFlag(flags, "hours", 0, { min: 0, max: 24 * 365 });
  const days = numberFlag(flags, "days", hours > 0 ? 0 : 3, { min: 0, max: 365 });
  if (days <= 0 && hours <= 0) throw new CliError("--days または --hours に正の値を指定してください");
  return {
    days,
    hours,
    seed: numberFlag(flags, "seed", 1, { integer: true }),
    db: stringFlag(flags, "db", "memory"),
    stepMs: numberFlag(flags, "step", 15, { min: 1, max: 3600 }) * 1000,
  };
}

export interface BacktestArgs {
  strategy: string;
  symbol?: string;
  days: number;
  source: BacktestSource;
  seed: number;
  /** 相場構造のフィルターの比較 (A〜G) */
  structureCompare?: true;
  /** pivotN 4 / 6 / 10 の頑健性 (structureCompare と併用) */
  pivotSweep?: true;
  /** 区間数 (比較は既定 5。通常のバックテストは --folds N を指定したときだけ区間別の成績を出す) */
  folds?: number;
  /** --source jupiter のトークン (mint か symbol。既定 SOL) */
  token?: string;
  /** --source ccxt の取引所 (この実行だけ CCXT_EXCHANGE を上書き。公開 API の足だけ・キーなし) */
  exchange?: string;
  /** 複数銘柄 (--symbols A,B。ccxt・synthetic) */
  symbols?: string[];
  /** 複数トークン (--tokens A,B。jupiter) */
  tokens?: string[];
  /** コストの前提 (--cost-model。省略 = native) */
  costModel?: BacktestCostModel;
  /** 基準足の上書き (--base-tf。戦略の基準足以下でそれを割り切れるときだけ使う。設定を変えて比べるときに足の細かさをそろえる) */
  baseTimeframe?: Timeframe;
}

/** カンマ区切りの一覧 (空白を除き、重複を除く) */
function listFlag(flags: ParsedArgs["flags"], name: string): string[] | undefined {
  if (flags[name] === undefined) return undefined;
  const items = [...new Set(stringFlag(flags, name, "").split(",").map((s) => s.trim()).filter(Boolean))];
  if (items.length === 0) throw new CliError(`--${name} に 1 つ以上指定してください (カンマ区切り)`);
  return items;
}

/** backtest の追加の引数 (--exchange / --symbols / --tokens / --cost-model / 通常の --folds) */
function parseBacktestExtras(flags: ParsedArgs["flags"], source: string, compare: boolean): Partial<BacktestArgs> {
  const out: Partial<BacktestArgs> = {};
  if (flags.exchange !== undefined) {
    if (source !== "ccxt") throw new CliError("--exchange は --source ccxt と一緒に指定してください");
    const ex = stringFlag(flags, "exchange", "").toLowerCase();
    if (!ccxtExchangeIds().includes(ex)) throw new CliError(`--exchange は ccxt の取引所の id です (例: binance / bybit / okx / kraken / coinbase / bitbank)。未知の取引所: ${ex}`);
    out.exchange = ex;
  }
  const symbols = listFlag(flags, "symbols");
  if (symbols) {
    if (source === "jupiter") throw new CliError("--source jupiter では --symbols ではなく --tokens A,B を指定してください");
    if (flags.symbol !== undefined) throw new CliError("--symbol と --symbols は同時に指定できません");
    out.symbols = symbols;
  }
  const tokens = listFlag(flags, "tokens");
  if (tokens) {
    if (source !== "jupiter") throw new CliError("--tokens は --source jupiter と一緒に指定してください");
    if (flags.token !== undefined) throw new CliError("--token と --tokens は同時に指定できません");
    out.tokens = tokens;
  }
  if ((symbols || tokens) && compare) throw new CliError("--structure-compare は 1 銘柄だけです (--symbol / --token を指定してください)");
  if (flags["cost-model"] !== undefined) {
    const cm = stringFlag(flags, "cost-model", "");
    if (!(BACKTEST_COST_MODELS as readonly string[]).includes(cm)) throw new CliError(`--cost-model は ${BACKTEST_COST_MODELS.join(" / ")} のどれかです`);
    out.costModel = cm as BacktestCostModel;
  }
  if (flags["base-tf"] !== undefined) {
    if (compare) throw new CliError("--base-tf は --structure-compare と一緒には使えません");
    const tf = stringFlag(flags, "base-tf", "");
    if (!(tf in TIMEFRAME_MS)) throw new CliError(`--base-tf は時間足です (${Object.keys(TIMEFRAME_MS).join(" / ")})。未知の値: ${tf}`);
    out.baseTimeframe = tf as Timeframe;
  }
  if (!compare && flags.folds !== undefined) {
    const folds = numberFlag(flags, "folds", 0, { min: 0, max: 20, integer: true });
    if (folds === 1) throw new CliError("--folds は 0 (区間別なし) か 2 以上にしてください");
    if (folds >= 2) out.folds = folds;
  }
  return out;
}

export function parseBacktestArgs(flags: ParsedArgs["flags"]): BacktestArgs {
  const compare = flags["structure-compare"] === true;
  const sweep = flags["pivot-sweep"] === true;
  if (sweep && !compare) throw new CliError("--pivot-sweep は --structure-compare と一緒に指定してください");
  // 比較は --strategy を省略すると all (フィルターの対象の戦略)
  const strategy = stringFlag(flags, "strategy", compare ? "all" : "");
  if (!strategy) throw new CliError("--strategy <戦略ID|all> を指定してください");
  if (strategy !== "all" && !getStrategy(strategy)) throw new CliError(`未知の戦略: ${strategy}`);
  const source = stringFlag(flags, "source", "synthetic");
  if (source === "gmo") throw new CliError("--source gmo は廃止しました (GMOコインの取引先を廃止したため)。synthetic / ccxt / jupiter のどれかです");
  if (!backtestSourceNames().includes(source)) throw new CliError(`--source は ${backtestSourceNames().join(" / ")} のどれかです`);
  if (flags.token !== undefined && source !== "jupiter") throw new CliError("--token は --source jupiter と一緒に指定してください");
  const token = source === "jupiter" ? stringFlag(flags, "token", "SOL") : undefined;
  if (source === "jupiter" && flags.symbol !== undefined) throw new CliError("--source jupiter では --symbol ではなく --token <mint|symbol> を指定してください");
  const symbol = flags.symbol === undefined ? undefined : stringFlag(flags, "symbol", "");
  return {
    strategy,
    ...(symbol ? { symbol } : {}),
    days: numberFlag(flags, "days", 30, { min: 0.01, max: 3650 }),
    source,
    seed: numberFlag(flags, "seed", 1, { integer: true }),
    ...(compare ? { structureCompare: true as const, folds: numberFlag(flags, "folds", 5, { min: 2, max: 20, integer: true }) } : {}),
    ...(sweep ? { pivotSweep: true as const } : {}),
    ...(token ? { token } : {}),
    ...parseBacktestExtras(flags, source, compare),
  };
}

export interface RegimeArgs {
  symbol: string;
  hours: number;
  timeframes: Timeframe[];
  stepMin: number;
}

export function parseRegimeArgs(flags: ParsedArgs["flags"]): RegimeArgs {
  const symbol = stringFlag(flags, "symbol", "");
  if (!symbol) throw new CliError("--symbol <銘柄> を指定してください (例: BTC/JPY)");
  const tfs = stringFlag(flags, "tf", DEFAULT_REGIME_TIMEFRAMES.join(","))
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  for (const t of tfs) if (!(t in TIMEFRAME_MS) || t === "1s") throw new CliError(`--tf に未対応の時間足があります: ${t} (${Object.keys(TIMEFRAME_MS).filter((k) => k !== "1s").join(", ")})`);
  if (tfs.length === 0) throw new CliError("--tf に時間足を指定してください");
  return {
    symbol,
    hours: numberFlag(flags, "hours", 3, { min: 0.1, max: 168 }),
    timeframes: [...new Set(tfs)] as Timeframe[],
    stepMin: numberFlag(flags, "step", 5, { min: 1, max: 1440 }),
  };
}

// ───────── 出力 ─────────

export interface Io {
  out(s: string): void;
  err(s: string): void;
}
const consoleIo: Io = { out: (s) => console.log(s), err: (s) => console.error(s) };

export const HELP = `自己学習型の仮想通貨自動売買ツール

使い方: npm run trader -- <コマンド> [オプション]

  run                         実時間で起動 (既定は paper)。ダッシュボードも起動します
  simulate [--days 3] [--hours N] [--seed 1] [--db memory] [--step 15]
                              合成データ + 仮想時計で高速にペーパー運転 (ネット不要)。OBSERVE_ONLY_STRATEGIES が未指定なら
                              スキャルピング・短期の戦略も発注する (2026-12 の方針の前の既定。運用の既定は trend_4h だけ取引)
  backtest --strategy <ID|all> [--symbol SYM] [--days 30] [--source synthetic|ccxt|jupiter] [--token <mint|symbol>] [--seed 1]
                              バックテスト (ccxt は CCXT_EXCHANGE の履歴、jupiter は GeckoTerminal の足 (--token、既定 SOL)。
                              STRUCTURE_* の構造フィルター込み。jupiter は成行だけ・コストは代わりのスリッページ + ネットワーク手数料)
                              [--exchange binance] ccxt の取引所をこの実行だけ上書き (公開 API の足だけ)
                              [--symbols A,B] / [--tokens A,B] 銘柄ごとに回して合計 (等加重) も表示。保有 (buy & hold) と比べる
                              [--cost-model native|jupiter] jupiter = 取得元によらず Jupiter のコスト (USD 建てのみ・成行だけ)
                              [--folds N] 区間別 (N 等分) の取引数・合計R・勝率・PF
                              [--base-tf 5m] 基準足 (損切り・トレーリングを判定する足) の上書き。戦略の基準足以下でそれを割り切れるときだけ
                              (既定: 転換で決済・高値追従ストップが有効なら主時間足の 1 つ下。設定を変えて比べるときは足の細かさをそろえる)
  backtest --structure-compare [--strategy <ID|all>] [--pivot-sweep] [--folds 5] [その他は backtest と同じ]
                              相場構造のフィルターの比較 (A: ラップなし 〜 G: conservative 版) を区間検証で表示
  regime --symbol SYM [--hours 3] [--tf 1m,15m,1h,4h] [--step 5]
                              各時刻の相場の状態 (レジーム) を運用と同じ判定で表示 (ccxt の履歴。先読みなし)
  intel                       情報収集を 1 回実行してブリーフを表示
  report [--all]              評価額・戦略別成績・学習の状態を表示 (DB_PATH)。paper は最新の口座リセット以降の成績
                              (--all でリセット前を含む全期間)
  resume                      キルスイッチ・日次停止を解除 (監査ログに記録)
  status                      設定と現在の状態を表示 (Jupiter の設定、いまの VENUES に無い取引先の建玉の警告も)
  jupiter check [--ultra]     Jupiter・GeckoTerminal・frankfurter (USD/JPY) の応答の形と既定の銘柄の mint を確かめる
                              (読み取りだけ。スワップは呼ばない。API キーは表示しない)
  orders                      保留中の注文 (受付済み・未約定、状態不明) を一覧
  orders resolve <clientId> --none
                              状態不明の注文を「約定なし」として解消 (取引所で約定していないことを確認してから)
  orders resolve <clientId> --filled --qty <数量> --price <価格>
                              状態不明の注文を「約定した」として解消 (推定扱いで記録し、学習には使いません)
                              動作中のエンジンは次のティックで、停止中なら次回の起動時に適用します (監査ログに記録)
                              状態不明 (escalated) でない注文には --force が必要です。
                              --none で取消に失敗した場合は確定せず、建玉の照会で確定させます
  paper reset --equity <円> [--confirm]
                              paper の口座を指定の評価額で作り直す (学習データは残す)。--confirm なしは確認だけ (dry run)。
                              保有中の建玉は「リセットで決済」として記帳上だけ閉じ、学習・成績には使いません。
                              エンジンの停止が必要です (sudo systemctl stop trader)。TRADING_MODE=live では実行できません

実弾 (live) は TRADING_MODE=live と LIVE_TRADING_CONFIRM=I_UNDERSTAND_REAL_MONEY_RISK の両方が必要です。
いまは live の発注先が無いため、live では起動しません (Jupiter の実弾は次の段階で実装予定)。`;

const venuesLine = (c: AppConfig) => `取引先: ${c.env.VENUES}${c.env.VENUES.split(",").some((v) => v.trim().startsWith("ccxt")) ? ` (ccxt: ${c.env.CCXT_EXCHANGE})` : ""}`;

function modeLines(c: AppConfig): { out: string[]; warn: string[] } {
  const out = [`モード: ${c.mode === "live" ? "実弾 (live)" : "ペーパー (paper)"}`];
  const warn: string[] = [];
  if (c.liveBlockedReason) warn.push(`警告: ${c.liveBlockedReason}`);
  if (c.mode === "live") warn.push("警告: 実弾モードです。実際の資金で発注します。");
  return { out, warn };
}

/**
 * status 用: 廃止した取引先 (gmo / oanda / alpaca / dex)・資産クラス (fx / stock)・戦略の id・環境変数 (GMO_* など) が
 * .env に残っていれば知らせる (廃止した値はエンジンも起動時に警告して無視する)。
 * OBSERVE_ONLY_STRATEGIES・JUPITER_TOKENS が 2026-12 より前の既定のままなら「注意」も出す。こちらは無視しない (書いてある以前の値がそのまま効く。
 * run の起動時も同じ「注意」をログに出す。起動は止めない)。live ならエンジンが起動しない旨も出す。
 * rawEnv は .env の生の値 (廃止した環境変数は loadConfig が読まないので、こちらで調べる)
 */
export function configCompatWarnings(c: AppConfig, rawEnv: Record<string, string | undefined> = process.env): string[] {
  const warn: string[] = [];
  try {
    effectiveVenues(c.env.VENUES, (m) => warn.push(`警告: ${m}`));
    const removed = parseWatchlist(c.env.WATCHLIST, (m) => warn.push(`警告: ${m}`)).filter((w) => isRemovedVenue(w.venue));
    if (removed.length > 0) {
      warn.push(`警告: WATCHLIST の ${removed.map((w) => `${w.venue}|${w.symbol}`).join(", ")} は廃止した取引先の銘柄のため無視します (.env から外してください)`);
    }
    assertLiveSupported(c.mode);
  } catch (e) {
    warn.push(`警告: ${e instanceof Error ? e.message : String(e)} (このままではエンジンが起動しません)`);
  }
  for (const w of removedEnvWarnings(rawEnv)) warn.push(`警告: ${w}`);
  for (const w of legacyDefaultWarnings(rawEnv)) warn.push(`注意: ${w}`);
  for (const w of newObserveOnlyCandidateWarnings(rawEnv)) warn.push(`注意: ${w}`);
  const ids = ALL_STRATEGIES.map((x) => x.id);
  for (const w of observeOnlyWarnings("OBSERVE_ONLY_STRATEGIES", c.env.OBSERVE_ONLY_STRATEGIES ?? [], ids)) warn.push(`警告: ${w}`);
  return warn;
}

/**
 * status・run 用: いまの VENUES に無い取引先の建玉 (例: VENUES を jupiter に切り替えた後に残った bitbank の BTC/JPY)。
 * 価格が取れないので損切り・決済が動かない。エンジンは起動を止めず建玉も消さない (従来どおり) ので、paper なら口座のリセットを勧める
 */
export function unconfiguredVenuePositionWarnings(c: AppConfig, positions: readonly { symbol: string; venue: string }[]): string[] {
  let kinds: Set<string>;
  try {
    kinds = new Set(effectiveVenues(c.env.VENUES).map((v) => v.split(":")[0]));
  } catch {
    return [];
  }
  // 合成データの銘柄の venue は "paper"
  const kindOf = (v: string) => (v === "paper" ? "synthetic" : v.split(":")[0]);
  const orphan = positions.filter((p) => !kinds.has(kindOf(p.venue)));
  if (orphan.length === 0) return [];
  return [
    `警告: 保有中の建玉 ${orphan.map((p) => `${p.symbol} (${p.venue})`).join(", ")} は、いまの VENUES (${c.env.VENUES}) に無い取引先の銘柄です。` +
      "価格が取れないため損切り・利確・決済が動きません (エンジンは起動し、建玉は消しません)。" +
      (c.mode === "paper"
        ? "`sudo systemctl stop trader` で止めてから `npm run trader -- paper reset --equity 100000 --confirm` で paper の口座を作り直すことを推奨します (学習データは残ります)"
        : "取引所で建玉を確認してください"),
  ];
}

function riskLines(c: AppConfig): string[] {
  const r = c.risk;
  return [
    "リスク上限 (.env):",
    `  1 トレードのリスク ${fmtPct(r.riskPerTrade)} / 日次損失 ${fmtPct(r.maxDailyLoss)} / 最大ドローダウン ${fmtPct(r.maxDrawdown)}`,
    `  最大保有数 ${r.maxOpenPositions} / 1 銘柄 ${fmtPct(r.maxPositionPct, 0)} / 発注 ${r.maxOrdersPerMinute} 回/分 / 期待値幅 ≥ コスト × ${r.minEdgeToCostRatio}`,
    `  資産クラス上限: ${Object.entries(r.maxExposureByClass).map(([k, v]) => `${k} ${fmtPct(v, 0)}`).join(" / ")} / ミーム最低流動性 $${fmtNum(r.memeMinLiquidityUsd, 0)}`,
  ];
}

/**
 * 読み取り系コマンド用: DB ファイルが無いときは新規作成せずエラーにする
 * (作業ディレクトリ違いで空の DB を作って「記録なし」と誤解するのを防ぐ)。メモリ DB は対象外
 */
function openExistingStore(dbPath: string): Store {
  if (dbPath !== "memory" && dbPath !== ":memory:" && !existsSync(dbPath)) {
    throw new CliError(`DB_PATH が見つかりません: ${resolve(dbPath)}。作業ディレクトリを確認してください`);
  }
  return createStore(dbPath);
}

// ───────── コマンド ─────────

/**
 * run 用: 同じ mode のエンジンの二重起動防止ロックを取得する (kv `engine:lock:<mode>`)。
 * 動いているエンジンがあれば (heartbeat が 60 秒以内) メッセージを出して undefined。古いロックは奪取してログに残す
 */
export function acquireRunLock(store: Store, mode: "paper" | "live", io: Io, now: number = Date.now()): LockOwner | undefined {
  const r = acquireEngineLock(store, mode, { now });
  if (!r.ok) {
    io.err(`エラー: ${r.message}。二重に起動しないため終了します`);
    return undefined;
  }
  if (r.stolen) {
    io.err(
      `警告: 古いエンジンのロックを引き継ぎました (pid ${r.stolen.pid}, host ${r.stolen.hostname}, ` +
        `最終 heartbeat ${Math.round((now - r.stolen.heartbeatAt) / 1000)} 秒前)。前回のエンジンが異常終了した可能性があります`,
    );
  }
  return { pid: r.lock.pid, hostname: r.lock.hostname, startedAt: r.lock.startedAt };
}

/**
 * run 用: 二重起動防止のロックを取ってから (heartbeat も開始してから) ランタイムを組み立てる。
 * buildRuntime は kv の状態 (risk:state・journal:open・決済計画・paper:snapshot) をメモリに読み込むので、
 * ロックより後に読む (ロックの前に読むと、その間に `paper reset` などが書き換えた状態を古い値で書き戻してしまう)。
 * ロックが取れなければ undefined (store は閉じる)。組み立ての失敗・組み立て中にロックを失った場合は後始末して例外 / undefined
 */
export async function prepareRunRuntime(
  config: AppConfig,
  io: Io,
  deps: {
    build?: (config: AppConfig, opts: { store: Store }) => Promise<Runtime>;
    openStore?: (path: string) => Store;
    now?: () => number;
  } = {},
): Promise<{ rt: Runtime; mode: "paper" | "live"; owner: LockOwner; heartbeat: { stop(): void; beat(): void }; lockLost: () => string | undefined; onLost: (fn: (reason: string) => void) => void; releaseLock: () => void } | undefined> {
  const now = deps.now ?? (() => Date.now());
  const store = (deps.openStore ?? createStore)(resolveDbPath(config));
  const mode = config.mode;
  const closeStore = () => {
    try {
      store.close();
    } catch {
      /* 既に閉じている */
    }
  };
  let owner: LockOwner | undefined;
  try {
    owner = acquireRunLock(store, mode, io, now());
  } catch (e) {
    closeStore();
    throw e;
  }
  if (!owner) {
    closeStore();
    return undefined;
  }
  const lockOwner = owner;
  const releaseLock = () => {
    try {
      releaseEngineLock(store, mode, lockOwner);
    } catch (e) {
      io.err(`警告: エンジンのロックの削除に失敗しました (${e instanceof Error ? e.message : String(e)})`);
    }
  };
  // 起動中 (シグナル待ちに入る前) にロックを失った場合も、待ちに入った時点で停止する
  let lockLostReason: string | undefined;
  let onLockLost: (reason: string) => void = () => undefined;
  const heartbeat = startEngineLockHeartbeat(store, mode, lockOwner, {
    now,
    onLost: (reason) => {
      lockLostReason = reason;
      onLockLost(reason);
    },
    onError: (msg, failures) => io.err(`警告: エンジンのロックの heartbeat の更新に失敗しました (${failures} 回目): ${msg}`),
  });
  let rt: Runtime;
  try {
    rt = await (deps.build ?? buildRuntime)(config, { store });
  } catch (e) {
    heartbeat.stop();
    releaseLock();
    closeStore();
    throw e;
  }
  if (rt.engine.mode !== mode) {
    heartbeat.stop();
    releaseLock();
    closeStore();
    throw new Error(`エンジンの mode (${rt.engine.mode}) が設定 (${mode}) と違います`);
  }
  return {
    rt, mode, owner: lockOwner, heartbeat, releaseLock,
    lockLost: () => lockLostReason,
    onLost: (fn) => {
      onLockLost = fn;
    },
  };
}

async function cmdRun(io: Io): Promise<number> {
  const config = loadConfig();
  const m = modeLines(config);
  m.out.forEach((l) => io.out(l));
  // live の発注先はまだ無い。DB・ロック・feed に触れる前に止める (fail-closed。buildRuntime・createBrokers も live を拒否する)
  if (config.mode === "live") {
    try {
      assertLiveSupported(config.mode);
    } catch (e) {
      io.err(`エラー: ${e instanceof Error ? e.message : String(e)}。TRADING_MODE=paper にしてください`);
      return 1;
    }
  }
  m.warn.forEach((l) => io.err(l));
  for (const w of removedEnvWarnings(process.env)) io.err(`警告: ${w}`);
  for (const w of legacyDefaultWarnings(process.env)) io.err(`注意: ${w}`);
  for (const w of newObserveOnlyCandidateWarnings(process.env)) io.err(`注意: ${w}`);
  const synDb = syntheticDbSwitchWarning(config, process.env);
  if (synDb) io.err(`警告: ${synDb}`);
  io.out(venuesLine(config));
  // 同じ mode のエンジンの二重起動防止 (同じ DB の kv にロックを書き、15 秒ごとに heartbeat を更新する)。
  // 状態を読み込む前にロックを取る (paper reset との競合防止)
  const prepared = await prepareRunRuntime(config, io);
  if (!prepared) return 1;
  const { rt, mode, heartbeat, releaseLock } = prepared;
  io.out(`銘柄: ${rt.instruments.map((i) => `${i.symbol} (${i.assetClass}, ${i.venue})`).join(", ")}`);
  unconfiguredVenuePositionWarnings(config, rt.engine.journal.list()).forEach((l) => io.err(l));
  if (rt.jupiter) formatJupiterSettings(rt.jupiter.settings).forEach((l) => io.out(l));
  io.out(`時間足: ${rt.timeframes.join(", ")} / 口座通貨: ${config.env.BASE_CURRENCY} / DB: ${resolveDbPath(config)}`);
  riskLines(config).forEach((l) => io.out(l));
  riskOverrideLines(rt.store, rt.engine.mode, config.risk, fmtTime).forEach((l) => io.out(l));
  io.out(`AI: ${rt.ai ? `有効 (${rt.ai.model})` : "無効 (ルールベース)"}`);

  // 組み立て中にロックを失った (別のプロセスが奪取した) なら、エンジンを起動しない
  const lostEarly = prepared.lockLost();
  if (lostEarly !== undefined) {
    io.err(`エラー: エンジンのロックを失いました (${lostEarly})。二重に動作しないよう起動しません`);
    heartbeat.stop();
    releaseLock();
    try {
      rt.close();
    } catch {
      /* 既に閉じている */
    }
    return 1;
  }

  let dash: DashboardServer | undefined;
  try {
    dash = await startDashboard(
      {
        status: () => rt.engine.status(),
        store: rt.store,
        learning: rt.learning,
        clock: rt.clock,
        baseCurrency: config.env.BASE_CURRENCY,
        toAccount: (c) => rt.fx.toAccount(c),
        quoteCurrencyOf: (s) => rt.hub.instrument(s)?.quoteCurrency,
        chartTimeframes: () => rt.hub.timeframes(),
        candles: (s, tf, n) => (rt.hub.timeframes() as string[]).includes(tf) ? rt.hub.chartCandles(s, tf as Timeframe, n) : undefined,
        // リスク設定タブ: 保存したら動作中の RiskManager に即座に読み直させる (エンジンの再起動は不要)
        riskSettings: { mode, envLimits: config.risk, onChange: () => rt.engine.risk.refreshLimits() },
      },
      { host: config.env.DASHBOARD_HOST, port: config.env.DASHBOARD_PORT, writeToken: config.env.DASHBOARD_WRITE_TOKEN },
    );
    io.out(`ダッシュボード: ${dash.url} (閲覧 + リスク設定の変更)`);
    if (!isLoopbackHost(config.env.DASHBOARD_HOST)) {
      io.err("警告: ダッシュボードがループバック以外で待ち受けています。認証が無いため外部公開は避けてください。");
      io.err(
        config.env.DASHBOARD_WRITE_TOKEN.length >= 16
          ? "  リスク設定の変更には DASHBOARD_WRITE_TOKEN の入力が必要です。"
          : "  DASHBOARD_WRITE_TOKEN (16 文字以上) が未設定のため、リスク設定は変更できません (閲覧のみ)。",
      );
    }
  } catch (e) {
    io.err(`警告: ダッシュボードを起動できませんでした (${e instanceof Error ? e.message : String(e)})。取引は続行します`);
  }

  try {
    await rt.engine.start();
  } catch (e) {
    // 起動に失敗したら後始末して異常終了 (systemd の Restart= で再起動できるようにする)
    io.err(`エラー: エンジンの起動に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    await rt.engine.stop().catch(() => undefined);
    await dash?.close().catch(() => undefined);
    heartbeat.stop();
    releaseLock();
    try {
      rt.close();
    } catch {
      /* 既に閉じている */
    }
    throw e;
  }
  io.out("起動しました。Ctrl+C で停止します (保有ポジションは自動決済しません)。");
  return await new Promise<number>((done) => {
    let stopping = false;
    const onSignal = async (sig: string, code = 0) => {
      if (stopping) return;
      stopping = true;
      io.out(`${sig} を受信: 停止します...`);
      try {
        heartbeat.stop();
        await rt.engine.stop();
        await dash?.close();
      } finally {
        // ロックを失った (別のエンジンが奪取した) 場合は相手のロックを消さない (releaseEngineLock は自分のものだけ消す)
        releaseLock();
        rt.close();
        io.out(`停止しました。保有ポジション ${rt.engine.journal.list().length} 件はそのままです。`);
        done(code);
      }
    };
    const onLockLost = (reason: string) => {
      io.err(`エラー: エンジンのロックを失いました (${reason})。二重に動作しないよう停止します`);
      void onSignal("LOCK_LOST", 1);
    };
    prepared.onLost(onLockLost);
    const lost = prepared.lockLost();
    if (lost !== undefined) onLockLost(lost);
    process.once("SIGINT", () => void onSignal("SIGINT"));
    process.once("SIGTERM", () => void onSignal("SIGTERM"));
  });
}

async function cmdSimulate(flags: ParsedArgs["flags"], io: Io): Promise<number> {
  const a = parseSimulateArgs(flags);
  const label = a.days > 0 ? `${a.days} 日${a.hours ? ` + ${a.hours} 時間` : ""}` : `${a.hours} 時間`;
  io.out(`シミュレーション開始: ${label} / 刻み ${a.stepMs / 1000} 秒 / シード ${a.seed} / DB ${a.db}`);
  // simulate は OBSERVE_ONLY_STRATEGIES が未指定なら 2026-12 の方針の前の既定 (スキャルピング・短期も発注する。新しい候補は観測専用) で動かす
  const observe = formatObserveOnly(parseObserveOnly(simulationLoadConfig(process.env).env.OBSERVE_ONLY_STRATEGIES ?? []));
  io.out(
    process.env.OBSERVE_ONLY_STRATEGIES === undefined
      ? `${observe} (simulate の既定 = 2026-12 の方針の前の既定 + 新しい候補の観測専用 ${SIMULATION_OBSERVE_ONLY}。運用の既定は trend_4h 以外すべて観測専用)`
      : observe,
  );
  const { report } = await runSimulation({
    days: a.days,
    hours: a.hours,
    seed: a.seed,
    db: a.db,
    stepMs: a.stepMs,
    onProgress: (p) =>
      io.err(`  ${fmtTime(p.now)} 評価額 ${fmtNum(p.equity, 0)} / 決済 ${p.trades} 件 / 保有 ${p.openPositions} 件 (${(((p.now - p.start) / (p.end - p.start)) * 100).toFixed(0)}%)`),
  });
  io.out(formatSimulationReport(report));
  return 0;
}

/** backtest の差し替え (テスト用): 設定・ccxt / jupiter の feed・現在時刻 */
export interface BacktestCliDeps {
  config?: AppConfig;
  /** ccxt の feed (既定 CcxtFeed.create。公開 API の足だけ・キーなし) */
  ccxtFeed?: (exchangeId: string) => MarketDataFeed;
  /** jupiter の feed (既定 GeckoTerminal の最良のプール)。onWarn は履歴が要求より短いときの警告 */
  jupiterFeed?: (token: string, onWarn: (msg: string) => void) => Promise<{ feed: MarketDataFeed; symbol: string }>;
  now?: number;
}

/** 日をまたぐ程度のずれは警告しない (取引所の最初・最後の足の端数) */
const COVERAGE_TOLERANCE_MS = 86_400_000;

export async function cmdBacktest(flags: ParsedArgs["flags"], io: Io, deps: BacktestCliDeps = {}): Promise<number> {
  const a = parseBacktestArgs(flags);
  const config = deps.config ?? loadConfig();
  // 足の取得元: synthetic (コア) か、trader が登録した ccxt / jupiter (TRADER_BACKTEST_SOURCES)
  const spec = a.source === "synthetic" ? undefined : backtestSourceSpec<BacktestSourceCtx>(a.source);
  if (a.source !== "synthetic" && !spec) throw new CliError(`未知の --source: ${a.source}`);
  const ctx: BacktestSourceCtx = { config, args: a, io, deps, feeds: new Map() };
  const structure = structureSettingsFromEnv(config.env);
  const sourceLabel = spec ? spec.label(ctx) : `合成データ (シード ${a.seed}${(a.symbols?.length ?? 0) > 1 ? "、銘柄ごとに +1" : ""})`;
  // コストの前提: --cost-model jupiter は取得元によらず Jupiter のコスト (手数料率 0・ネットワーク手数料・主要銘柄の代わりのモデル) で成行だけ
  const jupiterCost = a.costModel === "jupiter";
  const js = jupiterCost ? jupiterSettingsFromEnv(config.env) : undefined;
  const adjustInstrument = js ? (inst: Instrument) => jupiterCostInstrument(inst, { quoteSizeUsd: js.quoteSizeUsd, networkFeeUsd: js.networkFeeUsd }) : undefined;
  const marketOnly = spec?.marketOnly === true || jupiterCost;
  // 対象の銘柄 (複数なら銘柄ごとに同じ戦略を回し、最後に合計を出す)
  const targets: (string | undefined)[] = a.symbols ?? a.tokens ?? [a.source === "jupiter" ? a.token : a.symbol];
  const openTarget = async (target: string | undefined, i: number) => {
    const args: BacktestArgs = target === undefined ? a : a.source === "jupiter" ? { ...a, token: target } : { ...a, symbol: target };
    const opened = spec ? await spec.open({ ...ctx, args }) : undefined;
    return { feed: opened?.feed, symbol: opened?.symbol ?? target ?? "SYN/USDT", seed: a.source === "synthetic" ? a.seed + i : a.seed };
  };
  const common = (t: { feed: MarketDataFeed | undefined; symbol: string; seed: number }) => ({
    ...a,
    symbol: t.symbol,
    seed: t.seed,
    ...(t.feed ? { feed: t.feed } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    minEdgeToCostRatio: config.risk.minEdgeToCostRatio,
    riskPerTrade: config.risk.riskPerTrade,
    maxPositionPct: config.risk.maxPositionPct,
    // 指値 (maker) の前提を実運用 (LIMIT_ENTRY / LIMIT_TAKE_PROFIT。利確の指値は現在の mode で有効なときだけ) に合わせる。
    // Jupiter (取得元・コストの前提) は成行 (スワップ) だけなので指値なし
    ...(marketOnly ? {} : { limitOrders: limitOrdersFromEnv(config.env, config.mode) }),
    ...(adjustInstrument ? { adjustInstrument } : {}),
  });
  if (a.structureCompare) {
    const t = await openTarget(targets[0], 0);
    const folds = a.folds ?? 5;
    const rows = await runStructureCompare({ ...common(t), settings: structure, folds, ...(a.pivotSweep ? { pivotSweep: true } : {}) });
    io.out(`相場構造のフィルターの比較: ${t.symbol} / ${a.days} 日 / ${sourceLabel} / ${folds} 区間 / pivotN ${a.pivotSweep ? "4・6・10" : structure.config.pivotN}`);
    io.out(formatCompareRows(rows));
    compareFootnotes({ folds, ...(a.pivotSweep ? { pivotSweep: true } : {}) }).forEach((l) => io.out(l));
    return 0;
  }
  // 運用・パラメータ検証と同じく、STRUCTURE_MODE=filter なら対象の戦略を相場構造のフィルターでラップする
  // 最大保有 (MAX_HOLD_MINUTES) も実運用と同じ前提にする (0 = 無効)。テンポはバックテストに渡さない
  const maxHold = config.env.MAX_HOLD_MINUTES > 0 ? config.env.MAX_HOLD_MINUTES : undefined;
  // 読みの管理 (THESIS_*)・転換で決済 (REVERSAL_*) も実運用と同じ規則にする
  const thesis = thesisSettingsFromEnv(config.env);
  const reversal = reversalSettingsFromEnv(config.env);
  // 建値ストップ (BREAKEVEN_TRIGGER_R) も実運用と同じ規則にする
  const breakeven = breakevenSettingsFromEnv(config.env);
  // 高値追従ストップ (TRAIL_STOP_R) も実運用と同じ規則にする
  const rTrail = rTrailSettingsFromEnv(config.env);
  const targetLabel = targets.map((t) => t ?? (a.source === "synthetic" ? "SYN/USDT" : "既定の銘柄")).join(", ");
  io.out(
    `バックテスト: ${targetLabel} / ${a.days} 日 / ${sourceLabel} / 構造フィルター ${structure.mode === "filter" ? "あり" : "なし"}` +
      (maxHold !== undefined ? ` / 最大保有 ${maxHold} 分` : "") +
      ` / 読みの管理 ${thesis.enabled ? "有効" : "無効"} / 転換で決済 ${reversal.enabled ? "有効" : "無効"}` +
      ` / 建値ストップ ${breakevenEnabled(breakeven) ? `${breakeven.triggerR}R で発動` : "無効"}` +
      ` / 高値追従ストップ ${rTrailEnabled(rTrail) ? `高値から ${rTrail.distanceR}R` : "無効"}` +
      (a.folds ? ` / ${a.folds} 区間` : ""),
  );
  io.out(
    jupiterCost
      ? `コストの前提: Jupiter 相当 (--cost-model jupiter): 手数料率 0 / ネットワーク手数料 ${js!.networkFeeUsd} USD/約定 / ` +
          `スプレッド = 主要銘柄の代わりのモデルの片道 bps × 2 (流動性 $${JUPITER_BACKTEST_ASSUMED_LIQUIDITY_USD.toLocaleString("en-US")} を仮定、基準の約定代金 $${js!.quoteSizeUsd}) / ` +
          "スリッページ 0 / 成行だけ (指値なし)・空売りなし" + (a.source === "jupiter" ? " (--source jupiter の銘柄は運用と同じ銘柄定義のまま)" : "")
      : `コストの前提: 取得元の銘柄定義 (--cost-model native)${marketOnly ? " / 成行だけ (指値なし)" : " / 指値は LIMIT_ENTRY に従う"}`,
  );
  const results: SymbolStrategyResult[] = [];
  const now = deps.now ?? Date.now();
  for (const [i, target] of targets.entries()) {
    const t = await openTarget(target, i);
    const rows = await runBacktestCommand({
      ...common(t), strategies: configuredStrategies(structure), ...(maxHold !== undefined ? { maxHoldMinutes: maxHold } : {}), thesis, reversal, breakeven, rTrail,
    });
    printBacktestSymbol(io, t.symbol, rows, a.source === "synthetic" ? undefined : now);
    for (const r of rows) {
      if (!r.metrics || !r.trades || !r.equityCurve) continue;
      results.push({
        symbol: t.symbol, strategyId: r.strategyId, initialEquity: r.initialEquity ?? 1_000_000, trades: r.trades, equityCurve: r.equityCurve,
        ...(r.benchmark ? { benchmark: r.benchmark } : {}),
      });
    }
  }
  if (targets.length > 1) {
    io.out("");
    io.out(`■ ${targets.length} 銘柄の合計 (戦略ごと。リターン・最大DD は各銘柄を同じ重みで合成した評価額曲線、PF は損益を各銘柄の初期評価額に対する比率にして合算。保有も同じ合成)`);
    io.out(formatAggregateRows(aggregateAcrossSymbols(results)));
  }
  printExitReasonBreakdown(io, results, targets.length);
  io.out("※ 損益はクオート通貨建て (初期評価額 1,000,000)。期間の前にウォームアップ用の足を付けています。保有 = 同じ期間の最初の始値で買って最後の終値まで持った場合 (最大DD は終値)。");
  return 0;
}

/**
 * 決済理由の内訳 (戦略ごと・全銘柄の合計)。トレーリングのうち建値ストップ・高値追従ストップ・読みの管理の保護ストップでの決済は
 * 接尾辞 (建値)・(高値追従)・(読み) で分ける。取引の無い戦略は出さない
 */
function printExitReasonBreakdown(io: Io, results: readonly SymbolStrategyResult[], symbols: number): void {
  const byStrategy = new Map<string, SymbolStrategyResult["trades"][number][]>();
  for (const r of results) byStrategy.set(r.strategyId, [...(byStrategy.get(r.strategyId) ?? []), ...r.trades]);
  const withTrades = [...byStrategy].filter(([, ts]) => ts.length > 0);
  if (withTrades.length === 0) return;
  io.out("");
  io.out(`■ 決済理由の内訳 (戦略ごと${symbols > 1 ? `・${symbols} 銘柄の合計` : ""}。勝率は純損益 > 0、R は手数料込み)`);
  for (const [id, ts] of withTrades) {
    io.out(`  ${strategyLabelWithId(id)}`);
    io.out(formatExitReasonRows(exitReasonBreakdown(ts)));
  }
}

/** 1 銘柄の結果 (実際の期間・保有の成績・コストの前提・戦略の表・区間別) */
function printBacktestSymbol(io: Io, symbol: string, rows: BacktestRow[], now: number | undefined): void {
  const head = rows.find((r) => r.period);
  const p = head?.period;
  const b = head?.benchmark;
  io.out("");
  io.out(
    `■ ${symbol}` + (p ? `  期間 ${formatPeriod(p)}` : "") +
      (b ? `  保有 (buy & hold): ${b.returnPct >= 0 ? "+" : ""}${fmtPct(b.returnPct)} / 最大DD ${fmtPct(b.maxDrawdown)}` : ""),
  );
  const inst = rows.find((r) => r.instrument)?.instrument;
  if (inst) io.out(`  コスト: ${describeInstrumentCosts(inst)}`);
  if (now !== undefined) {
    const warned = new Set<string>();
    for (const r of rows) {
      if (!r.period) continue;
      const baseMs = TIMEFRAME_MS[r.baseTimeframe];
      const w = coverageWarning(r.period, Math.floor(now / baseMs) * baseMs, Math.max(COVERAGE_TOLERANCE_MS, 2 * baseMs));
      if (w && !warned.has(w)) {
        warned.add(w);
        io.err(`警告: ${symbol} (${r.baseTimeframe}): ${w}`);
        io.out(`  ※ ${w}`);
      }
    }
  }
  io.out(formatBacktestRows(rows, { benchmark: true }));
  const withFolds = rows.filter((r) => r.folds && r.folds.length > 0);
  if (withFolds.length > 0) {
    io.out(`  区間別 (${withFolds[0].folds!.length} 区間。通しの結果を期間で等分して切り出し、取引は決済時刻で数える。建玉・評価額は区間をまたいで持ち越す):`);
    for (const r of withFolds) {
      io.out(`  ${strategyLabelWithId(r.strategyId)}`);
      io.out(formatFoldRows(r.folds!));
    }
  }
}

/** trader が登録する backtest の足の取得元の文脈 */
interface BacktestSourceCtx {
  config: AppConfig;
  args: BacktestArgs;
  io: Io;
  deps?: BacktestCliDeps;
  /** 取引所ごとの ccxt の feed (複数銘柄で銘柄一覧を取り直さない) */
  feeds?: Map<string, MarketDataFeed>;
}

/** --source ccxt の取引所 (--exchange があればそれ、無ければ CCXT_EXCHANGE) */
export function backtestExchangeOf(config: AppConfig, args: Pick<BacktestArgs, "exchange">): string {
  return args.exchange ?? config.env.CCXT_EXCHANGE;
}

/** 円建ての取引所 (既定の銘柄を BTC/JPY にする) */
const JPY_EXCHANGES = ["bitflyer", "bitbank", "coincheck", "zaif"];

/** trader の backtest の足の取得元: ccxt (--exchange か CCXT_EXCHANGE の足)・jupiter (GeckoTerminal の最良のプールの足。成行だけ) */
const TRADER_BACKTEST_SOURCES: BacktestSourceSpec<BacktestSourceCtx>[] = [
  {
    name: "ccxt",
    label: ({ config, args }) => `ccxt ${backtestExchangeOf(config, args)}`,
    async open({ config, args, io, deps, feeds }) {
      const ex = backtestExchangeOf(config, args);
      let feed = feeds?.get(ex);
      if (!feed) {
        io.out(`ccxt (${ex}) から履歴を取得します (公開 API の足だけ・キーなし)...`);
        feed = deps?.ccxtFeed ? deps.ccxtFeed(ex) : CcxtFeed.create(ex);
        feeds?.set(ex, feed);
      }
      const symbol = args.symbol ?? (JPY_EXCHANGES.includes(ex) ? "BTC/JPY" : "BTC/USDT");
      return { feed, symbol };
    },
  },
  {
    name: "jupiter",
    label: () => "Jupiter (GeckoTerminal の足)",
    open: ({ config, args, io, deps }) => {
      const token = args.token ?? "SOL";
      const onWarn = (m: string) => io.err(`警告: ${m}`);
      return deps?.jupiterFeed ? deps.jupiterFeed(token, onWarn) : jupiterBacktestFeed(config, token, args.days, io, onWarn);
    },
    marketOnly: true,
  },
];
for (const spec of TRADER_BACKTEST_SOURCES) registerBacktestSource(spec);

/**
 * backtest --source jupiter: トークン (mint か symbol) を解決し、GeckoTerminal の最良のプールの足を返す feed を作る。
 * 銘柄定義は運用と同じ jupiterInstrument (コスト = 代わりのスリッページのモデル + ネットワーク手数料、指値なし)。
 * 履歴が --days より短ければ onWarn で知らせて取れた分で続ける (実際の期間はバックテストの結果に出す)
 */
async function jupiterBacktestFeed(
  config: AppConfig, token: string, days: number, io: Io, onWarn: (msg: string) => void,
): Promise<{ feed: MarketDataFeed; symbol: string }> {
  const js = jupiterSettingsFromEnv(config.env);
  const client = new JupiterClient({ ...(js.apiKey ? { apiKey: js.apiKey } : {}), ...(js.ratePerSec !== undefined ? { ratePerSec: js.ratePerSec } : {}) });
  const specs = await resolveFixedTokens(client, [token], (m, d) => io.err(`警告: ${m}${d ? ` ${JSON.stringify(d)}` : ""}`));
  const spec = specs[0];
  if (!spec) throw new CliError(`トークンが見つかりません: ${token}`);
  const inst = jupiterInstrument({ ...spec, source: "fixed" }, { quoteSizeUsd: js.quoteSizeUsd, networkFeeUsd: js.networkFeeUsd, minNotionalUsd: js.minNotionalUsd });
  const gecko = new GeckoTerminalClient({ callsPerMinute: js.geckoCallsPerMin });
  const pool = await gecko.bestPoolFor(spec.mint);
  if (!pool) throw new CliError(`GeckoTerminal に ${inst.symbol} (${spec.mint}) のプールが見つかりません`);
  const pages = Math.ceil((days * 1440) / 1000) + 1;
  io.out(
    `Jupiter: ${inst.symbol} (${inst.assetClass}, mint ${spec.mint}) / プール ${pool.name ?? pool.address} / ` +
      `GeckoTerminal から履歴を取得します (1m の基準足なら約 ${pages} 回、${js.geckoCallsPerMin} 回/分で約 ${Math.ceil(pages / js.geckoCallsPerMin)} 分)...`,
  );
  return { feed: new GeckoHistoryFeed(gecko, inst, pool.address, Date.now, undefined, onWarn), symbol: inst.symbol };
}

/** jupiter check: Jupiter・GeckoTerminal・frankfurter の応答の形を確かめる (読み取りだけ。キーは表示しない) */
async function cmdJupiter(positionals: string[], flags: ParsedArgs["flags"], io: Io): Promise<number> {
  const sub = positionals[0] ?? "check";
  if (sub !== "check" || positionals.length > 1) throw new CliError("使い方: npm run trader -- jupiter check [--ultra]");
  const config = loadConfig();
  const js = jupiterSettingsFromEnv(config.env);
  const client = new JupiterClient({ ...(js.apiKey ? { apiKey: js.apiKey } : {}), ...(js.ratePerSec !== undefined ? { ratePerSec: js.ratePerSec } : {}) });
  const gecko = new GeckoTerminalClient({ callsPerMinute: js.geckoCallsPerMin });
  const r = await runJupiterCheck(client, gecko, { out: (s) => io.out(s), includeUltra: flags.ultra === true });
  // USD/JPY の日次のレート (frankfurter.app)
  const fx = new UsdJpyRateSource();
  const rate = await fx.refresh(true);
  io.out(rate ? `  OK  frankfurter USD/JPY: ${rate.rate} (${rate.date})` : `  NG  frankfurter USD/JPY: ${fx.status().lastError ?? "取得できません"} (概算 1 USD = 150 JPY で換算します)`);
  formatJupiterSettings(js).forEach((l) => io.out(l));
  return r.ok && rate !== undefined ? 0 : 1;
}

async function cmdRegime(flags: ParsedArgs["flags"], io: Io): Promise<number> {
  const a = parseRegimeArgs(flags);
  const config = loadConfig();
  // ccxt の CCXT_EXCHANGE (既定 bitbank) の足で判定する
  const feed = CcxtFeed.create(config.env.CCXT_EXCHANGE);
  io.out(`ccxt (${config.env.CCXT_EXCHANGE}) から履歴を取得します...`);
  const sc = structureSettingsFromEnv(config.env).config;
  const structure = { pivotN: sc.pivotN, breakMode: sc.breakMode, reversalMode: sc.reversalMode, chopM: sc.chopM, chopR: sc.chopR };
  io.out(await runRegimeCommand({ feed, symbol: a.symbol, hours: a.hours, timeframes: a.timeframes, stepMin: a.stepMin, structure }));
  return 0;
}

/** 外部から集めた文字列を端末に出す前に、制御文字と双方向制御文字を取り除く (表示の乗っ取り防止) */
const cleanText = (s: string) => s.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, "");

/**
 * `intel` コマンドの IntelService。情報源の信頼度はエンジンと同じく現在の mode のキー (`intel:sourceReliability:<mode>`) を読む
 * (mode なしの旧キーを読まない)。sources はテスト用 (既定は設定の情報源)
 */
export function createCliIntelService(config: AppConfig, store: Store, sources?: IntelSource[]): IntelService {
  const ai = config.ai.enabled ? { apiKey: config.ai.apiKey, model: config.ai.model } : undefined;
  return new IntelService({
    store,
    mode: config.mode,
    sources: sources ?? createDefaultSources({ env: { NEWS_RSS_FEEDS: config.env.NEWS_RSS_FEEDS, CRYPTOPANIC_TOKEN: config.env.CRYPTOPANIC_TOKEN } }),
    ...(ai ? { ai } : {}),
  });
}

async function cmdIntel(io: Io): Promise<number> {
  const config = loadConfig();
  const store = createStore(resolveDbPath(config));
  try {
    const svc = createCliIntelService(config, store);
    io.out("情報収集を実行しています...");
    const now = Date.now();
    const b = await svc.refresh(now);
    io.out(`=== マーケットブリーフ (${fmtTime(b.generatedAt)}, ${b.stub ? "ルールベース" : "AI 分析"}) ===`);
    io.out(`リスクオン指数: ${b.riskOn.toFixed(2)} (-1 リスクオフ 〜 1 リスクオン)`);
    io.out(`要約: ${cleanText(b.summary)}`);
    const biases = Object.values(b.biases).sort((x, y) => y.confidence - x.confidence).slice(0, 15);
    io.out("");
    io.out("■ 資産別のバイアス (信頼度の高い順)");
    for (const x of biases) {
      io.out(`  ${cleanText(x.asset).padEnd(8)} センチメント ${fmtSigned(x.sentiment, 2).padStart(6)} / 信頼度 ${x.confidence.toFixed(2)} / イベント ${x.eventRisk.toFixed(2)}${x.blackoutUntil && x.blackoutUntil > now ? ` / ${fmtTime(x.blackoutUntil)} まで停止` : ""}`);
    }
    if (biases.length === 0) io.out("  (なし)");
    io.out(`監視候補: ${b.watchlist.length ? b.watchlist.map(cleanText).join(", ") : "(なし)"}`);
    const ev = b.events.filter((e) => e.ts >= now - 3_600_000 && e.impact === "high").sort((x, y) => x.ts - y.ts).slice(0, 10);
    io.out("■ 重要イベント");
    for (const e of ev) io.out(`  ${fmtTime(e.ts)} ${cleanText(e.currency ?? "")} ${cleanText(e.title)}`);
    if (ev.length === 0) io.out("  (なし)");
    return 0;
  } finally {
    store.close();
  }
}

/** DB からの成績・学習レポート */
export function buildReportText(config: AppConfig, store: Store, now: number = Date.now(), opts: { allTime?: boolean } = {}): string {
  const ccy = config.env.BASE_CURRENCY;
  const lines: string[] = [];
  lines.push(`=== レポート (${fmtTime(now)}, DB: ${resolveDbPath(config)}) ===`);
  // paper の口座のリセット (paper reset) があれば、paper の評価額・成績は最新のリセット以降 (--all で全期間)
  const reset = latestPaperReset(store);
  if (reset) {
    lines.push(
      opts.allTime
        ? `paper の口座のリセット: 最新 ${fmtTime(reset.at)} (${fmtNum(reset.toEquity, 0)} ${ccy})。全期間 (--all) を表示します`
        : `paper の評価額・成績は最新の口座リセット (${fmtTime(reset.at)}, ${fmtNum(reset.toEquity, 0)} ${ccy}) 以降です (全期間は report --all)`,
    );
  }
  for (const mode of ["paper", "live"] as const) {
    const st = equityStats(equitySinceReset(store.listEquity({ mode }), reset, opts));
    if (!st) continue;
    lines.push(
      `評価額 (${mode}): ${fmtNum(st.first, 0)} → ${fmtNum(st.last, 0)} ${ccy} (${fmtSigned(st.last - st.first)} / ${fmtPct(st.first ? st.last / st.first - 1 : 0)})` +
        `  最高 ${fmtNum(st.max, 0)} / 最低 ${fmtNum(st.min, 0)} / 最大DD ${fmtPct(st.maxDrawdown)}  期間 ${fmtTime(st.from)} 〜 ${fmtTime(st.to)}`,
    );
  }
  const allTrades = store.listTrades();
  // 口座のリセットで記帳上だけ閉じた取引 (wallet_reset) は成績に入れない
  const trades = performanceTrades(allTrades, reset, opts);
  const resetClosed = allTrades.filter((t) => isLearningExcludedTrade(t) && (opts.allTime || !reset || t.exitTs >= reset.at)).length;
  // 保存済みの気配が無いので為替は概算表で換算する
  const fx = createFxConverter({ baseCurrency: ccy, getQuote: () => undefined });
  const wins = trades.filter((t) => t.netPnl > 0).length;
  lines.push(`取引数: ${trades.length} (勝率 ${fmtPct(trades.length ? wins / trades.length : 0, 1)})`);
  const reasons = Object.entries(exitReasonCounts(trades)).map(([k, v]) => `${EXIT_REASON_LABEL[k as ExitReason] ?? k} ${v}`);
  if (reasons.length) lines.push(`決済理由: ${reasons.join(" / ")}`);
  if (resetClosed) lines.push(`リセットで決済: ${resetClosed} 件 (成績・学習の集計から除外)`);
  const toAcct = (c: string) => fx.toAccount(c);
  const quoteOf = (t: TradeRecord) => quoteCurrencyOfSymbol(t.symbol);
  const rates = exitFxRates(store);
  // 買い・取引所で可能な売りと、paper で再現した空売り (live では実行できない) を分けて表示する
  lines.push("", "■ 方向別の成績");
  lines.push(renderSideTable(summarizeBySide(trades, toAcct, quoteOf, rates), ccy));
  const simShorts = trades.filter(isSimulatedShortTrade);
  lines.push("", `■ 戦略別の成績${simShorts.length ? " (live で実行できる取引。空売り (paper 再現) を除く)" : ""} (口座通貨換算は決済時点のレート。記録が無いものは概算レート)`);
  lines.push(renderStrategyTable(summarizeByStrategy(liveExecutableTrades(trades), toAcct, quoteOf, rates), ccy));
  if (simShorts.length) {
    lines.push("", "■ 戦略別の成績 (空売り (paper 再現)。live では空売りしません)");
    lines.push(renderStrategyTable(summarizeByStrategy(simShorts, toAcct, quoteOf, rates), ccy));
  }
  // 注文の種類 (成行 / 指値) 別の取引数・手数料の maker / taker の内訳・平均の手数料率と、指値の約定率 (mode 別)
  lines.push("", "■ 注文の種類と手数料 (エントリーの注文の種類別。記録の無い古い取引は成行・内訳なし)");
  lines.push(renderOrderTypeTable(summarizeByOrderType(trades, toAcct, quoteOf, rates), ccy));
  for (const mode of ["paper", "live"] as const) {
    const ls = readLimitStats(store, mode);
    if (ls.since === undefined) continue;
    lines.push(`  指値の約定率 (${mode}):`, renderLimitStats(ls));
  }
  // テンポ (エントリー頻度の目標) の探索のエントリーと通常のエントリーの成績 (取引の印 entryContext.features.tempoExplore で分ける)
  lines.push("", "■ テンポの探索と通常のエントリー");
  lines.push(renderTempoTable(summarizeByTempo(trades, toAcct, quoteOf, rates), ccy));
  // 読みの管理 (THESIS_EXIT): 途中・期限での読み外れ、期限で読み当たり → 延長、期限前に決着 の成績と期限での的中率
  lines.push("", `■ 読みの答え合わせ (読みの管理 ${thesisSettingsFromEnv(config.env).enabled ? "有効" : "無効"})`);
  lines.push(renderThesisTable(summarizeThesis(trades, toAcct, quoteOf, rates), ccy));
  // 転換で決済 (REVERSAL_EXIT): 件数・勝率・純損益・平均R・含み益で決済した件数・勝ちの取引が取れた利確までの距離の割合
  lines.push("", `■ 転換で決済 (REVERSAL_EXIT ${reversalSettingsFromEnv(config.env).enabled ? "有効" : "無効"})`);
  lines.push(renderReversalTable(summarizeReversal(trades, toAcct, quoteOf, rates), ccy));
  // 学習状態は取引 mode (paper / live) 別。report は読み取り専用なので、起動時の移行などの書き込みは DB に反映しない
  const learning = new LearningService({ store: new ReadOnlyOverlayStore(store), mode: config.mode, getStrategy: (id) => getStrategy(id) });
  lines.push("", `学習状態: ${config.mode}`);
  lines.push(renderLearning(learning.snapshot({ now, adjustmentLimit: 20 })));
  return lines.join("\n");
}

function cmdReport(flags: ParsedArgs["flags"], io: Io): number {
  if (flags.all !== undefined && flags.all !== true) throw new CliError("--all は値を取りません");
  const config = loadConfig();
  const store = openExistingStore(resolveDbPath(config));
  try {
    io.out(buildReportText(config, store, Date.now(), { allTime: flags.all === true }));
    return 0;
  } finally {
    store.close();
  }
}

const RESOLVE_HINT = [
  "  約定していない: npm run trader -- orders resolve <clientId> --none",
  "  約定した:       npm run trader -- orders resolve <clientId> --filled --qty <数量> --price <価格>",
];

/** 保留中の注文 1 件の表示 */
function pendingOrderLine(o: PendingOrder): string {
  return (
    `  ${o.escalated ? "[状態不明] " : ""}${o.symbol} ${o.kind === "entry" ? "エントリー" : "決済"} ${o.side} ${o.qty} clientId=${o.clientId}` +
    `${o.orderId ? ` orderId=${o.orderId}` : ""} 状態 ${o.status}${o.unknownCount ? ` (不明 ${o.unknownCount} 回)` : ""} 発注 ${fmtTime(o.createdAt)}` +
    `${o.lastError ? ` ${cleanText(o.lastError)}` : ""}`
  );
}

/** 状態不明 (escalated) の保留注文の警告 (resume のときに表示する) */
function escalatedWarnings(store: Store, mode: "paper" | "live"): string[] {
  const esc = new PendingOrders({ store, mode }).escalated();
  if (esc.length === 0) return [];
  return [
    `警告: 状態不明の注文が ${esc.length} 件残っています (${mode})。解消するまで新規エントリーは止まったままです (決済は続けます)。`,
    ...esc.map(pendingOrderLine),
    "取引所で注文と建玉を確認し、次のどちらかで解消してください (エンジンは建玉の照会でも自動的に確定させます):",
    ...RESOLVE_HINT,
  ];
}

/**
 * キルスイッチ・日次停止の解除 (config.mode のリスク状態だけ)。解除した場合 resumed: true。
 * 状態不明の保留注文が残っていれば warnings に一覧と `orders resolve` の案内を入れる (解除自体は行う)
 */
export function resumeTrading(
  config: AppConfig,
  store: Store,
  now: number = Date.now(),
  by = "cli",
): { resumed: boolean; message: string; warnings: string[] } {
  const mode = config.mode;
  const risk = new RiskManager(config.risk, store, { mode });
  const st = risk.state();
  const warnings = escalatedWarnings(store, mode);
  if (!st.killSwitch && st.haltedUntil === undefined) return { resumed: false, message: `停止状態ではありません (${mode}、変更なし)`, warnings };
  const last = store.listEquity({ mode }).at(-1);
  risk.resume({ ...(last ? { equity: last.equity } : {}), now, by });
  // 別プロセスで動作中のエンジンはメモリ上の状態を持つので、kv の再開要求でも依頼する (同じ mode のエンジンが次のティックで適用)
  requestResume(store, { at: now, by, mode });
  const what = st.killSwitch ? `キルスイッチ (${st.killSwitch.reason})` : `日次停止 (${fmtTime(st.haltedUntil)} まで)`;
  return { resumed: true, message: `${what} を解除しました。監査ログに記録しました。`, warnings };
}

function cmdResume(io: Io): number {
  const config = loadConfig();
  const store = openExistingStore(resolveDbPath(config));
  try {
    const r = resumeTrading(config, store);
    io.out(r.message);
    if (r.resumed) io.out("※ 実行中のエンジンへは再開要求として伝えました。次のティックで自動的に反映されます (再起動は不要)。エンジンが停止中なら次回起動時の状態から再開します。");
    r.warnings.forEach((l) => io.err(l));
    return 0;
  } finally {
    store.close();
  }
}

/** `orders`: 保留中の注文と、まだ適用されていない解消の要求 (config.mode) */
export function pendingOrdersText(config: AppConfig, store: Store): string {
  const mode = config.mode;
  const pending = new PendingOrders({ store, mode }).list();
  const lines: string[] = [];
  if (pending.length === 0) lines.push(`保留中の注文はありません (${mode})`);
  else {
    lines.push(`保留中の注文 (${mode}): ${pending.length} 件`);
    lines.push(...pending.map(pendingOrderLine));
    if (pending.some((o) => o.escalated)) {
      lines.push("", "状態不明の注文がある間は新規エントリーを止めています (決済は続けます。建玉の照会で確定すれば自動で再開します)。");
      lines.push("取引所で注文と建玉を確認してから、次のどちらかで解消できます:", ...RESOLVE_HINT);
    }
  }
  const reqs = peekResolveRequests(store, mode);
  if (reqs.length) {
    lines.push("", `適用待ちの解消要求: ${reqs.length} 件 (動作中のエンジンは次のティック、停止中なら次回の起動時に適用)`);
    for (const r of reqs) lines.push(`  clientId=${r.clientId} ${r.outcome === "none" ? "約定なし" : `約定 ${r.qty} @ ${r.price}`} (${fmtTime(r.at)})`);
  }
  return lines.join("\n");
}

export interface ResolveArgs {
  clientId: string;
  outcome: "none" | "filled";
  qty?: string;
  price?: number;
  /** 状態不明 (escalated) ではない注文も解消する */
  force?: boolean;
}

/**
 * `orders resolve` の引数解析。--none と --filled のどちらか一方 (--filled は --qty と --price が必要)。
 * 数量・価格は 10 進の正の有限数だけを受け付ける。余分な位置引数はエラー
 */
export function parseResolveArgs(positionals: string[], flags: ParsedArgs["flags"]): ResolveArgs {
  if (positionals.length > 1) throw new CliError(`余分な引数があります: ${positionals.slice(1).join(" ")} (clientId は 1 つだけ指定してください)`);
  // `--none <clientId>` / `--force <clientId>` の書き方も受け付ける (値付きフラグとして解析されるため)
  const ids = [positionals[0], ...[flags.none, flags.filled, flags.force].map((v) => (typeof v === "string" ? v : undefined))].filter(
    (v): v is string => v !== undefined,
  );
  if (new Set(ids).size > 1) throw new CliError(`clientId が複数指定されています: ${[...new Set(ids)].join(", ")}`);
  const clientId = ids[0];
  if (!clientId) throw new CliError("解消する注文の clientId を指定してください (npm run trader -- orders で一覧)");
  const known = new Set(["none", "filled", "qty", "price", "force"]);
  const unknown = Object.keys(flags).filter((k) => !known.has(k));
  if (unknown.length) throw new CliError(`orders resolve に未知のオプションがあります: ${unknown.map((k) => `--${k}`).join(" ")}`);
  const force = flags.force !== undefined;
  const none = flags.none !== undefined;
  const filled = flags.filled !== undefined;
  if (none === filled) throw new CliError("--none (約定なし) か --filled --qty <数量> --price <価格> (約定した) のどちらか一方を指定してください");
  if (none) {
    if (flags.qty !== undefined || flags.price !== undefined) throw new CliError("--none には --qty / --price を指定できません");
    return { clientId, outcome: "none", ...(force ? { force: true } : {}) };
  }
  const qtyStr = stringFlag(flags, "qty", "");
  if (!qtyStr) throw new CliError("--filled には --qty <約定数量> が必要です");
  if (!POSITIVE_DECIMAL_RE.test(qtyStr)) throw new CliError(`--qty には 10 進の正の数値を指定してください (指定値: ${qtyStr})`);
  const qty = D(qtyStr);
  if (!qty.isFinite() || !qty.gt(0)) throw new CliError(`--qty には正の数値を指定してください (指定値: ${qtyStr})`);
  if (flags.price === undefined) throw new CliError("--filled には --price <約定価格> が必要です");
  const priceStr = stringFlag(flags, "price", "");
  if (!POSITIVE_DECIMAL_RE.test(priceStr)) throw new CliError(`--price には 10 進の正の数値を指定してください (指定値: ${priceStr})`);
  const price = Number(priceStr);
  if (!Number.isFinite(price) || !(price > 0)) throw new CliError("--price には正の数値を指定してください");
  return { clientId, outcome: "filled", qty: qty.toString(), price, ...(force ? { force: true } : {}) };
}

/**
 * 保留中の注文の解消を要求する (kv `orders:resolveRequests:<mode>`)。
 * 動作中のエンジンは次のティックで、停止中なら次回の起動時に適用し、監査ログ order.manual_resolve を残す
 */
export function requestOrderResolve(config: AppConfig, store: Store, a: ResolveArgs, now: number = Date.now(), by = "cli"): { request: ResolveRequest; message: string } {
  const mode = config.mode;
  const o = new PendingOrders({ store, mode }).get(a.clientId);
  if (!o) throw new CliError(`保留中の注文が見つかりません (${mode}, clientId=${a.clientId})。npm run trader -- orders で一覧を確認してください`);
  if (!o.escalated && !a.force) {
    throw new CliError(
      `この注文は状態不明 (escalated) ではありません (状態 ${o.status})。エンジンの照会で確定するのを待ってください。` +
        "取引所で注文と建玉を確認したうえで強制的に解消する場合は --force を付けてください",
    );
  }
  if (a.outcome === "filled" && D(a.qty!).gt(D(o.qty))) {
    throw new CliError(`--qty (${a.qty}) が注文数量 (${o.qty}) を超えています`);
  }
  const request: ResolveRequest = {
    id: randomUUID(),
    clientId: a.clientId,
    outcome: a.outcome,
    ...(a.outcome === "filled" ? { qty: a.qty, price: a.price } : {}),
    ...(a.force ? { force: true } : {}),
    at: now,
    by,
  };
  requestResolve(store, mode, request);
  store.audit({
    ts: now,
    type: "order.manual_resolve_requested",
    data: {
      mode, clientId: a.clientId, symbol: o.symbol, kind: o.kind, outcome: a.outcome, ...(a.outcome === "filled" ? { qty: a.qty, price: a.price } : {}),
      escalated: Boolean(o.escalated), ...(a.force ? { force: true } : {}), by,
    },
  });
  const what = a.outcome === "none" ? "約定なし" : `約定 (数量 ${a.qty} / 価格 ${a.price}、推定扱い・学習には使いません)`;
  return {
    request,
    message:
      `${o.symbol} ${o.kind === "entry" ? "エントリー" : "決済"} (clientId=${a.clientId}) を「${what}」として解消する要求を登録しました。` +
      "動作中のエンジンは次のティックで、停止中なら次回の起動時に適用します (監査ログに記録)。",
  };
}

function cmdOrders(positionals: string[], flags: ParsedArgs["flags"], io: Io): number {
  const sub = positionals[0];
  if (sub !== undefined && sub !== "list" && sub !== "resolve") throw new CliError(`未知のサブコマンド: orders ${sub} (orders / orders resolve)`);
  if (sub !== "resolve" && positionals.length > 1) throw new CliError(`余分な引数があります: ${positionals.slice(1).join(" ")}`);
  const args = sub === "resolve" ? parseResolveArgs(positionals.slice(1), flags) : undefined;
  const config = loadConfig();
  const store = openExistingStore(resolveDbPath(config));
  try {
    if (!args) {
      io.out(pendingOrdersText(config, store));
      return 0;
    }
    io.out(requestOrderResolve(config, store, args).message);
    return 0;
  } finally {
    store.close();
  }
}

/**
 * status 用のテンポの 1 行 (目標・直近 1 時間のエントリー数・テンポ・上限・探索・最大保有)。
 * エンジンと同じく、この mode の直近 1 時間の取引と保有中のポジションのエントリー時刻から計算する
 * (エントリーが 1 件も無いときのテンポはエンジンの起動時刻が分からないので 0 と表示する。実行中の値はダッシュボード)
 */
export function tempoStatusLine(config: AppConfig, store: Pick<Store, "listTrades">, mode: "paper" | "live", openEntryTs: number[], now: number): string {
  const env = config.env;
  const target = env.TARGET_ENTRIES_PER_HOUR ?? 0;
  const tc = target > 0 ? new TempoController({ targetPerHour: target, capMultiplier: env.TEMPO_CAP_MULTIPLIER ?? 2 }) : undefined;
  // 口座のリセットで記帳上だけ閉じた取引 (wallet_reset) はエントリーの数に入れない (エントリー自体はリセット前の口座のもの)
  if (tc) tc.seed(tempoSeedTimestamps(store.listTrades({ since: now - tc.windowMs, mode }).filter((t) => !isLearningExcludedTrade(t)).map((t) => t.entryTs), openEntryTs, now, tc.windowMs));
  const explore = mode === "paper" || env.TEMPO_ALLOW_LIVE_EXPLORE === true;
  return formatTempoLine(tempoStatusView(tc, now, explore), env.MAX_HOLD_MINUTES ?? 0);
}

/**
 * status 用の戦略一覧。表示名に id を [] で添える (OBSERVE_ONLY_STRATEGIES / STRUCTURE_STRATEGIES は id で指定するため)。
 * 観測専用・相場構造フィルターの対象かどうかも付ける
 */
function observeScopeTag(rules: ReturnType<typeof parseObserveOnly>, id: string): string {
  const scope = observeOnlyScope(rules, id);
  return scope === undefined ? "" : scope === "全クラス" ? "観測専用" : `観測専用 (${scope})`;
}

/** 決済を自分で管理する戦略 (Strategy.managesOwnExit。trend_4h・mid_trend_follow) の status の表示 */
export const OWN_EXIT_TAG = "自前の決済 (建値ストップ・転換で決済・読みの管理・最大保有の上限は適用しない)";

export function strategyStatusLines(config: AppConfig): string[] {
  const observe = parseObserveOnly(config.env.OBSERVE_ONLY_STRATEGIES ?? []);
  const structure = structureSettingsFromEnv(config.env);
  const filtering = structure.mode === "filter" ? new Set(structure.strategies) : new Set<string>();
  const out = [`戦略 (${ALL_STRATEGIES.length} 本。環境変数では [ ] の id で指定):`, formatObserveOnly(observe)];
  // VENUES が jupiter だけなら、板 (order book) が必要な戦略は評価されない (Jupiter の feed に板が無い)
  const venues = effectiveVenues(config.env.VENUES).map((v) => v.split(":")[0].trim().toLowerCase());
  const jupiterOnly = venues.length > 0 && venues.every((v) => v === JUPITER_VENUE);
  for (const s of ALL_STRATEGIES) {
    const tags = [
      observeScopeTag(observe, s.id), filtering.has(s.id) ? "構造フィルター対象" : "",
      jupiterOnly && s.requiresBook ? "板が必要: Jupiter では動きません" : "",
      s.managesOwnExit ? OWN_EXIT_TAG : "",
    ].filter(Boolean);
    out.push(`  ${strategyLabelWithId(s.id)} / ${horizonLabel(s.horizon)}${tags.length ? ` / ${tags.join("・")}` : ""}`);
  }
  return out;
}

/**
 * status の「決済済みトレード」の行。口座のリセットで記帳上だけ閉じた取引 (wallet_reset) は数えない。
 * paper はリセットがあれば最新のリセット以降の件数 (live の取引はすべて数える)
 */
export function settledTradesLine(store: Pick<Store, "listTrades" | "kvGet">, mode: "paper" | "live"): string {
  const reset = mode === "paper" ? latestPaperReset(store) : undefined;
  const n = performanceTrades(store.listTrades(), reset).length;
  return `決済済みトレード: ${n} 件${reset ? ` (paper はリセット ${fmtTime(reset.at)} 以降)` : ""}`;
}

function cmdStatus(io: Io): number {
  const config = loadConfig();
  const m = modeLines(config);
  m.out.forEach((l) => io.out(l));
  m.warn.forEach((l) => io.err(l));
  configCompatWarnings(config).forEach((l) => io.err(l));
  const synDb = syntheticDbSwitchWarning(config, process.env);
  if (synDb) io.err(`警告: ${synDb}`);
  io.out(venuesLine(config));
  io.out(`監視銘柄 (WATCHLIST): ${config.env.WATCHLIST || "(既定)"}`);
  if (config.env.VENUES.split(",").some((v) => v.trim().toLowerCase() === JUPITER_VENUE)) formatJupiterSettings(jupiterSettingsFromEnv(config.env)).forEach((l) => io.out(l));
  strategyStatusLines(config).forEach((l) => io.out(l));
  const dbPath = resolveDbPath(config);
  io.out(`口座通貨: ${config.env.BASE_CURRENCY} / DB: ${dbPath} / AI: ${config.ai.enabled ? config.ai.model : "無効"}`);
  riskLines(config).forEach((l) => io.out(l));
  const store = openExistingStore(dbPath);
  try {
    const now = Date.now();
    const mode = config.mode;
    // .env の値 (上の riskLines) に対する、ダッシュボードの上書き値と実効値
    riskOverrideLines(store, mode, config.risk, fmtTime).forEach((l) => io.out(l));
    const risk = new RiskManager(config.risk, store, { mode });
    const h = risk.isHalted(now);
    io.out(`停止状態 (${mode}): ${h.halted ? h.reason : "なし"}`);
    const eq = store.listEquity({ mode }).at(-1);
    io.out(`最新の評価額: ${eq ? `${fmtNum(eq.equity, 0)} ${config.env.BASE_CURRENCY} (${fmtTime(eq.ts)}, ${eq.mode})` : "(記録なし)"}`);
    const open = new TradeJournal({ store, mode }).list();
    unconfiguredVenuePositionWarnings(config, open).forEach((l) => io.err(l));
    const thesis = thesisSettingsFromEnv(config.env);
    const plans = readExitPlans(store, mode);
    io.out(`保有ポジション (${mode}): ${open.length} 件`);
    for (const p of open) {
      // 読みの期限 (読みの管理を使う建玉だけ): 期限の時刻と 監視中 / 延長中 (延長中は上限の時刻)
      const plan = plans[p.id];
      // 決済を自分で管理する戦略の建玉は読みの管理を使わない (最大保有の時間切れだけ)
      const ownExit = managesOwnExit(p.strategyId);
      const ms = plan && !ownExit ? activeThesisMs(thesis, plan.expectedMs, plan.maxHoldMs, initialRiskPerUnit(p.entryPrice, p.initialStop)) : undefined;
      const th = ms === undefined
        ? ""
        : plan?.thesis?.extendedAt !== undefined
          ? ` / 読みの期限 ${fmtTime(p.entryTs + ms)} → 延長中 (上限 ${fmtTime(p.entryTs + ms * Math.max(1, thesis.extendMult))})`
          : ` / 読みの期限 ${fmtTime(p.entryTs + ms)} (監視中)`;
      // 建値ストップ (発動済みの建玉だけ)
      const be = plan?.breakeven ? ` / 建値ストップ ${plan.breakeven.stop} (${fmtTime(plan.breakeven.armedAt)} に発動)` : "";
      const own = ownExit ? ` / 自前の決済${plan?.maxHoldMs ? ` (最大保有 ${fmtTime(p.entryTs + plan.maxHoldMs)} まで)` : ""}` : "";
      io.out(`  ${p.symbol} ${p.direction === "long" ? "買い" : "売り"} ${p.qty} @ ${p.entryPrice} (${strategyLabel(p.strategyId)}, ${fmtTime(p.entryTs)})${th}${be}${own}`);
    }
    const pending = new PendingOrders({ store, mode }).list();
    if (pending.length) {
      io.out(`保留中の注文 (${mode}): ${pending.length} 件 (取引所で状態を確認してください。解消は npm run trader -- orders)`);
      for (const o of pending) io.out(pendingOrderLine(o));
    }
    io.out(tempoStatusLine(config, store, mode, open.map((p) => p.entryTs), now));
    io.out(`読みの管理 (THESIS_EXIT): ${formatThesisSettings(thesis)}${thesis.enabled && (config.env.MAX_HOLD_MINUTES ?? 0) > 0 ? ` / 読みの期限の上限 ${config.env.MAX_HOLD_MINUTES} 分 (MAX_HOLD_MINUTES)` : ""}`);
    io.out(`建値ストップ (BREAKEVEN_TRIGGER_R=${breakevenSettingsFromEnv(config.env).triggerR}): ${formatBreakevenSettings(breakevenSettingsFromEnv(config.env))}`);
    io.out(`高値追従ストップ (TRAIL_STOP_R=${rTrailSettingsFromEnv(config.env).distanceR}): ${formatRTrailSettings(rTrailSettingsFromEnv(config.env))}`);
    const rev = reversalSettingsFromEnv(config.env);
    io.out(
      `転換で決済 (REVERSAL_EXIT): ${formatReversalSettings(rev)} — REVERSAL_EXIT=${rev.enabled} / REVERSAL_EXIT_PIVOT_N=${rev.pivotN} / ` +
        `REVERSAL_EXIT_BUFFER_ATR=${rev.bufferAtr} / REVERSAL_EXIT_STRATEGIES=${rev.strategies.length ? rev.strategies.join(",") : "(空 = すべて)"}` +
        (rev.enabled && config.env.STRUCTURE_EXIT_ON_REVERSAL ? " (STRUCTURE_EXIT_ON_REVERSAL=true と重複)" : ""),
    );
    io.out(`指値: エントリー ${config.env.LIMIT_ENTRY ? "有効" : "無効"} (期限 ${config.env.LIMIT_ENTRY_TIMEOUT_MS !== undefined ? `${config.env.LIMIT_ENTRY_TIMEOUT_MS}ms` : "主時間足 (20 秒〜15 分)"}) / 利確の板置き ${effectiveLimitTakeProfit(config.env, mode) ? "有効" : config.env.LIMIT_TAKE_PROFIT ? "無効 (live では使わない: LIMIT_TAKE_PROFIT は paper 専用)" : "無効"}`);
    const tps = new RestingTakeProfits({ store, mode }).list();
    if (tps.length) {
      io.out(`板に置いた利確の指値 (${mode}): ${tps.length} 件`);
      for (const t of tps) io.out(`  ${t.symbol} ${t.side === "buy" ? "買い" : "売り"} ${t.qty} @ ${t.price} 約定済み ${t.appliedQty} 状態 ${t.status}${t.exit ? ` (決済 ${t.exit.reason} のため取消中)` : ""} ${t.clientId}`);
    }
    const ls = readLimitStats(store, mode);
    if (ls.since !== undefined) io.out(`指値の約定率 (${mode}):\n${renderLimitStats(ls)}`);
    const plan = store.latestPlan();
    io.out(`最新の計画: ${plan ? `${fmtTime(plan.generatedAt)} (有効期限 ${fmtTime(plan.validUntil)})` : "(なし)"}`);
    const brief = store.latestBrief();
    io.out(`最新のブリーフ: ${brief ? `${fmtTime(brief.generatedAt)} リスクオン ${brief.riskOn.toFixed(2)}` : "(なし)"}`);
    io.out(settledTradesLine(store, mode));
    return 0;
  } finally {
    store.close();
  }
}

export interface PaperResetArgs {
  equity: number;
  confirm: boolean;
}

/** `paper reset` の引数解析 (--equity <円> 必須、--confirm は値を取らない) */
export function parsePaperResetArgs(positionals: string[], flags: ParsedArgs["flags"]): PaperResetArgs {
  if (positionals[0] !== "reset" || positionals.length > 1) {
    throw new CliError(`使い方: npm run trader -- paper reset --equity <円> [--confirm] (指定: paper ${positionals.join(" ") || "(なし)"})`);
  }
  const unknown = Object.keys(flags).filter((k) => k !== "equity" && k !== "confirm");
  if (unknown.length) throw new CliError(`paper reset に未知のオプションがあります: ${unknown.map((k) => `--${k}`).join(" ")}`);
  if (flags.confirm !== undefined && flags.confirm !== true) throw new CliError("--confirm は値を取りません (--confirm だけを付けてください)");
  if (flags.equity === undefined || flags.equity === true) throw new CliError("--equity <新しい評価額 (円)> を指定してください (例: --equity 100000)");
  let equity: number;
  try {
    equity = validateResetEquity(flags.equity);
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e));
  }
  return { equity, confirm: flags.confirm === true };
}

/**
 * `paper reset`: paper の口座を作り直す (学習データは残す)。confirm が無ければ dry run (書き込まない)。
 * live (TRADING_MODE=live) とエンジンの動作中は拒否する。終了コードを返す
 */
export function paperResetCommand(config: AppConfig, store: Store, a: PaperResetArgs, io: Io, now: number = Date.now(), by = "cli"): number {
  try {
    assertPaperOnly({ tradingModeEnv: config.env.TRADING_MODE, mode: config.mode });
  } catch (e) {
    io.err(`エラー: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const running = paperEngineRunning(store, now);
  if (running.running) {
    io.err(`エラー: ${running.message}`);
    return 1;
  }
  if (!a.confirm) {
    const plan = planWalletReset(store, { equity: a.equity, now });
    io.out("=== paper の口座のリセット (確認のみ・まだ何も変更していません) ===");
    formatWalletResetPlan(plan).forEach((l) => io.out(l));
    io.out("");
    io.out(`実行するには: npm run trader -- paper reset --equity ${a.equity} --confirm`);
    return 0;
  }
  try {
    const r = executeWalletReset(store, { equity: a.equity, now, by });
    io.out("=== paper の口座をリセットしました ===");
    formatWalletResetPlan(r.plan).forEach((l) => io.out(l));
    io.out("");
    io.out(`監査ログ paper.wallet_reset と kv paper:resets に記録しました。エンジンを起動すると ${fmtNum(a.equity, 0)} ${config.env.BASE_CURRENCY} から再開します (sudo systemctl start trader)。`);
    return 0;
  } catch (e) {
    if (e instanceof WalletResetError) {
      io.err(`エラー: ${e.message}`);
      return 1;
    }
    if (isDbBusyError(e)) {
      io.err("エラー: DB が別のプロセスに使われていて書き込めませんでした (何も変更していません)。エンジン・ダッシュボードなどが止まっていることを確認して、もう一度実行してください");
      return 1;
    }
    throw e;
  }
}

function cmdPaper(positionals: string[], flags: ParsedArgs["flags"], io: Io): number {
  const a = parsePaperResetArgs(positionals, flags);
  const config = loadConfig();
  const store = openExistingStore(resolveDbPath(config));
  try {
    return paperResetCommand(config, store, a, io);
  } finally {
    store.close();
  }
}

export async function main(argv: string[] = process.argv.slice(2), io: Io = consoleIo): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
    if (args.flags.help || args.command === "help") {
      io.out(HELP);
      return 0;
    }
    if (args.command === "gmo") throw new CliError("gmo コマンド (gmo check) は廃止しました (GMOコインの取引先を廃止したため)");
    if (args.command !== "orders" && args.command !== "paper" && args.command !== "jupiter" && args.positionals.length > 0) {
      throw new CliError(`余分な引数があります: ${args.positionals.join(" ")} (${args.command} は位置引数を取りません)`);
    }
    switch (args.command) {
      case "run":
        return await cmdRun(io);
      case "simulate":
        return await cmdSimulate(args.flags, io);
      case "backtest":
        return await cmdBacktest(args.flags, io);
      case "regime":
        return await cmdRegime(args.flags, io);
      case "intel":
        return await cmdIntel(io);
      case "report":
        return cmdReport(args.flags, io);
      case "resume":
        return cmdResume(io);
      case "status":
        return cmdStatus(io);
      case "orders":
        return cmdOrders(args.positionals, args.flags, io);
      case "paper":
        return cmdPaper(args.positionals, args.flags, io);
      case "jupiter":
        return await cmdJupiter(args.positionals, args.flags, io);
      default:
        io.err(`未知のコマンド: ${args.command}\n`);
        io.out(HELP);
        return 2;
    }
  } catch (e) {
    io.err(`エラー: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof CliError ? 2 : 1;
  }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
      // 異常終了時は残ったタイマー等があっても確実に終わらせる
      if (code !== 0) setTimeout(() => process.exit(code), 500).unref();
    },
    (e) => {
      console.error(e);
      process.exitCode = 1;
    },
  );
}
