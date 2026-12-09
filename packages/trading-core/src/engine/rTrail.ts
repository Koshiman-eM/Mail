/**
 * 高値追従ストップ (TRAIL_STOP_R)。純粋なモジュール (価格は引数で渡す。I/O・乱数なし)。
 *
 * エントリー後の有利な極値 (買いは高値、売りは安値) から、当初のリスク (|建値 − 当初ストップ|) × distanceR だけ離れた位置にストップを置く。
 *   - 極値を更新するたびにストップが同じだけ動く (買いは引き上げ、売りは引き下げ)。distanceR = 1 なら当初ストップ付近から始まる。
 *   - 緩めない: 極値は戻らず、実効のストップは 当初・戦略のトレーリング・読みの管理の保護ストップ・建値ストップ・このストップ のうち最もきついもの。
 *     当初ストップより有利なときだけ使う (呼び出し側が比べる)。
 *   - 極値: PositionManager は journal の高値・安値 (気配の仲値。エントリー時は建値から始まる)、バックテストは確定した足の高値・安値
 *     (その足のストップの判定の後に進める = 先読みしない)、仮想トレードは仲値の有利な極値 (判定の後に進める)。
 *   - 決済を自分で管理する戦略 (managesOwnExit) には掛けない (呼び出し側が判定する)。
 *   - このストップでの決済は "trailing" で、記録に rTrailStopExit を付ける (ParamTuner のトレーリングの調整の根拠から外す)。
 * R・価格は統計値・判定値なので number で計算する (会計値ではない)。
 */
import type { CoreEnv } from "../core/config";

export interface RTrailSettings {
  /** 有利な極値からストップまでの距離 (当初のリスクの何倍か。0 で無効。TRAIL_STOP_R) */
  distanceR: number;
}

/** 無効 (従来どおり)。設定を渡さないとき・既定 */
export const RTRAIL_DISABLED: Readonly<RTrailSettings> = { distanceR: 0 };

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** 環境変数から (未設定・不正なら無効 = config の既定値 0 と同じ) */
export function rTrailSettingsFromEnv(env: Partial<Pick<CoreEnv, "TRAIL_STOP_R">>): RTrailSettings {
  const d = env.TRAIL_STOP_R;
  return { distanceR: finite(d) && d >= 0 ? d : RTRAIL_DISABLED.distanceR };
}

/** 有効か (distanceR > 0) */
export function rTrailEnabled(s: RTrailSettings | undefined): s is RTrailSettings {
  return !!s && finite(s.distanceR) && s.distanceR > 0;
}

/** 設定の 1 行表示 (status / backtest の見出し用) */
export function formatRTrailSettings(s: RTrailSettings | undefined): string {
  if (!rTrailEnabled(s)) return "無効 (TRAIL_STOP_R=0)";
  return `有効 (エントリー後の高値 (売りは安値) から当初のリスクの ${s.distanceR}R 離れた位置へ、ストップを追従して引き上げ)`;
}

/**
 * 高値追従ストップの価格: 買い = 極値 − distanceR × リスク、売り = 極値 + distanceR × リスク。
 * 無効・極値やリスクが不正 (0 以下・非有限)・結果が 0 以下なら undefined
 */
export function rTrailStopPrice(
  s: RTrailSettings | undefined, direction: "long" | "short", extreme: number, risk: number,
): number | undefined {
  if (!rTrailEnabled(s)) return undefined;
  if (!(finite(extreme) && extreme > 0) || !(finite(risk) && risk > 0)) return undefined;
  const d = s.distanceR * risk;
  const stop = direction === "long" ? extreme - d : extreme + d;
  return finite(stop) && stop > 0 ? stop : undefined;
}
