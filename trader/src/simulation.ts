/**
 * trader の simulate: コアの runSimulation (src/engine/simulate.ts) に、trader の設定 (VENUES=synthetic・WATCHLIST なし) と
 * buildRuntime (合成フィード) を渡す。
 * 観測専用 (OBSERVE_ONLY_STRATEGIES) は、環境変数 (.env を含む) で指定していなければ SIMULATION_OBSERVE_ONLY (2026-12 の方針の前の既定 + 新しい候補 (trend_4h_filter・momentum_1d) は観測専用) を使う。
 * simulate はエンジン全体 (スキャルピング・短期の戦略を含む) を合成データで動かすためのもので、運用の既定 (trend_4h 以外は観測専用) にすると
 * ほぼ発注しなくなるため。指定していればその値 (空文字を含む)
 */
import { loadConfig, type AppConfig } from "./appConfig";
import {
  assertSimulationDb as coreAssertSimulationDb, runSimulation as coreRunSimulation,
  type SimulationOptions, type SimulationRuntimeFactory,
} from "@trading/core/engine/simulate";
import { buildRuntime, syntheticDbPath, type Runtime } from "./engine/setup";

export * from "@trading/core/engine/simulate";

/**
 * simulate の観測専用の既定 (環境変数で OBSERVE_ONLY_STRATEGIES を指定していないとき)。2026-12 の方針 (trend_4h だけ取引) の前の既定で、
 * スキャルピング・短期の戦略も発注させる。新しい候補 (trend_4h_filter・momentum_1d) は simulate でも観測専用 (コアの既定と同じ)
 */
export const SIMULATION_OBSERVE_ONLY = "scalp_rebound,short_ema_trend:meme,mid_trend_follow,trend_4h_filter,momentum_1d";

/** simulate の設定の読み込み: OBSERVE_ONLY_STRATEGIES が未指定 (undefined) なら SIMULATION_OBSERVE_ONLY */
export function simulationLoadConfig(env: Record<string, string | undefined>): AppConfig {
  return loadConfig(env.OBSERVE_ONLY_STRATEGIES === undefined ? { ...env, OBSERVE_ONLY_STRATEGIES: SIMULATION_OBSERVE_ONLY } : env);
}

/** trader の simulate の部品 */
const TRADER_SIMULATION_FACTORY: SimulationRuntimeFactory = {
  loadConfig: (env) => simulationLoadConfig(env),
  simulationEnv: { VENUES: "synthetic", WATCHLIST: "" },
  // 実運転用の DB_PATH と、その合成データ用 (<ベース名>-synthetic.db) は使えない
  guardedDbPaths: (config) => [syntheticDbPath(config.env.DB_PATH)],
  buildRuntime: (config, opts) => buildRuntime(config as AppConfig, opts),
};

/** 合成データ + 仮想時計による高速ペーパー運転 (factory 省略時は trader の部品) */
export async function runSimulation(
  o: Omit<SimulationOptions, "factory"> & { factory?: SimulationRuntimeFactory } = {},
): Promise<Awaited<ReturnType<typeof coreRunSimulation>> & { runtime: Runtime }> {
  const r = await coreRunSimulation({ ...o, factory: o.factory ?? TRADER_SIMULATION_FACTORY });
  return r as typeof r & { runtime: Runtime };
}

/** simulate が使えない DB か (DB_PATH と合成データ用の DB は拒否) */
export function assertSimulationDb(db: string, env: Record<string, string | undefined>): void {
  coreAssertSimulationDb(TRADER_SIMULATION_FACTORY, db, env);
}
