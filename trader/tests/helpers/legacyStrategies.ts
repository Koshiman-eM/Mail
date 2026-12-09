/**
 * 2026-12 の方針 (trend_4h だけ取引し、ほかは観測専用) の前の OBSERVE_ONLY_STRATEGIES の既定 (= コアの DEFAULT_OBSERVE_ONLY_STRATEGIES)。
 * スキャルピング・短期の戦略が発注することを前提にした試験は、これを OBSERVE_ONLY_STRATEGIES に明示して渡す
 * (trader の既定 TRADER_DEFAULT_OBSERVE_ONLY では trend_4h 以外は発注しないため)。
 * 新しく足した候補 (trend_4h_filter・momentum_1d) はコアの既定でも観測専用なので、ここにも入れる (以前の既定で発注していた戦略だけが発注する前提を保つ)
 */
export const LEGACY_OBSERVE_ONLY = "scalp_rebound,short_ema_trend:meme,mid_trend_follow,trend_4h_filter,momentum_1d";
