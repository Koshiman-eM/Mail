import type { Candle, Signal, Strategy, StrategyContext } from "../core/types";
import { TIMEFRAME_MS } from "../core/types";
import { atr, closesOf, sma } from "../indicators/series";
import { buildEntrySignal, candlesOf, clamp, entryBlocked, exitSignal, period, positionSide } from "./common";

/**
 * 中期・日足の時系列モメンタム (momentum_1d)。買いだけ。
 *
 * 確定した日足だけで判定する (i = 最後の確定足、c = 終値):
 * - モメンタム mom[i] = c[i] / c[i − lookbackBars] − 1
 * - エントリー (建玉なし・低流動性でない): mom[i] > 0 かつ mom[i − 1] <= 0 (0 を上に越えた足だけ。前の足ですでにプラスなら入らない)
 *   かつ 終値 > SMA(trendSma)。
 * - 売り (空売り) はしない。取引所で空売りできる銘柄 (canShort) でも出さない: 研究で検証したのは買いだけで、売り側は検証していないため。
 * - 当初の損切り: 価格 − stopAtr × ATR(14) (日足)。利確なし。汎用のトレーリング (trailingStopPct) も付けない (trend_4h と同じくシグナルから外す。
 *   パラメータに trailAtr を持たないので、もともと付かない)。
 * - 決済 (保有中。エントリー後に日足が 1 本以上確定してから): mom[i] < 0 または 終値 < SMA(trendSma) で決済シグナル (flat)。
 * - 最大保有: maxHoldBars 本 (既定 365 本 = 1 年)。
 * - 期待値: 標準の buildEntrySignal。利確もトレーリング幅も無いので、目安は損切り幅 (stopAtr × ATR) × 確信度
 *   (日足の 3 ATR は往復コストよりはるかに大きいので、RiskManager の「期待値 ≥ 比 × コスト」は実質いつも通る。コストで絞る戦略ではない)。
 * - 確信度: 0.5 + 0.25 × (lookbackBars 本前からの上げ幅 / ATR、0〜1) + 0.25 × (終値 − SMA) / ATR (0〜1)。0.5〜1。
 *   使い道はサイズ (RiskManager: リスク額 × (0.5 + 0.5 × 確信度))・期待値・同じ銘柄で複数の戦略が出たときのスコア。
 * - managesOwnExit: 建値ストップ・転換で決済・読みの管理・最大保有の上限 (MAX_HOLD_MINUTES) を掛けない (src/core/types.ts の Strategy)。
 * - 相場構造のフィルター (DEFAULT_STRUCTURE_STRATEGIES) には入れない (自前のトレンドの判定 (SMA) を持つ)。既定で観測専用。
 *
 * 1 つの評価に使う足の本数は固定 (MOMENTUM_HISTORY_BARS) にして、ATR (Wilder) の初期値の違いで運用とバックテストの判定がずれないようにする。
 * Jupiter の feed の日足は約 180 本しか無いので、本数は 120・trendSma の上限は 80 にしている (日足が無い間は何も出さない)。
 */

/** 評価に使う日足の本数 (固定。パラメータの上限でも必要な本数 (max(56 + 2, 80, 15) + 20 = 100) が収まる) */
export const MOMENTUM_HISTORY_BARS = 120;

/** パラメータに応じた必要な本数 (max(モメンタムの比較 + 2, SMA, ATR) + 20) */
export function momentumWarmupBars(lookbackBars: number, trendSma: number): number {
  return Math.max(lookbackBars + 2, trendSma, 15) + 20;
}

/** エントリー後に確定した足 (終値の時刻 = 開始 + 足の幅 がエントリーより後) */
function barsSinceEntry(c: readonly Candle[], openedAt: number, tfMs: number): Candle[] {
  return c.filter((b) => b.ts + tfMs > openedAt);
}

export const momentum1d: Strategy = {
  id: "momentum_1d",
  horizon: "mid",
  assetClasses: ["crypto"],
  // trend_4h と同じ (方向・トレンドは戦略の中で判定する。低流動性では entryBlocked で入らない)
  regimes: ["trend_up", "trend_down", "range", "high_vol", "low_liquidity"],
  primaryTimeframe: "1d",
  timeframes: ["1d"],
  warmup: momentumWarmupBars(28, 50),
  managesOwnExit: true,
  defaultParams: {
    /** モメンタムを測る本数 (28 本 = 4 週間) */
    lookbackBars: 28,
    /** トレンドの SMA の期間 */
    trendSma: 50,
    stopAtr: 3,
    /** 最大保有 (365 本 = 1 年) */
    maxHoldBars: 365,
  },
  paramBounds: {
    lookbackBars: [21, 56],
    // 上限 80 は Jupiter の日足の本数 (約 180) と評価に使う 120 本に収まるように
    trendSma: [30, 80],
    stopAtr: [2, 4],
    maxHoldBars: [60, 730],
  },
  evaluate(ctx: StrategyContext): Signal | null {
    const p = ctx.params;
    const lb = period(p.lookbackBars, 2);
    const smaP = period(p.trendSma, 2);
    const need = momentumWarmupBars(lb, smaP);
    const c = candlesOf(ctx, "1d", Math.max(MOMENTUM_HISTORY_BARS, need));
    const n = c.length;
    if (n < need) return null;
    const i = n - 1;
    const cur = c[i];
    const closes = closesOf(c);
    const a = atr(c, 14)[i];
    const s = sma(closes, smaP)[i];
    const mom = closes[i] / closes[i - lb] - 1;
    const momPrev = closes[i - 1] / closes[i - 1 - lb] - 1;
    if (![a, s, mom, momPrev].every(Number.isFinite) || !(a > 0)) return null;
    const features: Record<string, number> = { mom, momPrev, sma: s, atr1d: a, smaDistAtr: (cur.close - s) / a };

    const side = positionSide(ctx);
    if (side) {
      // 買いだけの戦略なので売りの建玉は持たない (あっても判定しない。損切り・最大保有が守る)
      if (side !== "long") return null;
      // エントリー後に確定した日足が無ければ判定しない (エントリー前の足で決済しない)
      if (barsSinceEntry(c, ctx.position!.openedAt, TIMEFRAME_MS["1d"]).length === 0) return null;
      if (mom < 0) return exitSignal(ctx, momentum1d, 0.6, `${lb} 日のモメンタムがマイナス`, features);
      if (cur.close < s) return exitSignal(ctx, momentum1d, 0.6, `終値が SMA${smaP} を割り込み`, features);
      return null;
    }

    if (entryBlocked(ctx)) return null;
    // 0 を上に越えた足だけ (前の足ですでにプラスなら入らない) + 終値 > SMA
    if (!(mom > 0 && momPrev <= 0 && cur.close > s)) return null;
    const confidence = 0.5 + 0.25 * clamp((closes[i] - closes[i - lb]) / a) + 0.25 * clamp((cur.close - s) / a);
    const sig = buildEntrySignal({
      ctx,
      strategy: momentum1d,
      direction: "long",
      confidence,
      atr: a,
      lastPrice: cur.close,
      reason: `日足の ${lb} 日モメンタムがプラスに転換 + 終値が SMA${smaP} の上`,
      features,
    });
    if (!sig) return null;
    // 汎用のトレーリング (気配の極値) は付けない (決済はモメンタム・SMA の決済シグナルと当初の損切り)
    const { trailingStopPct: _unused, ...rest } = sig;
    return rest;
  },
};
