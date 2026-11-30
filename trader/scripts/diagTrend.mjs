// 改善の傾向の確認 (読み取り専用。DB を書き換えない)。
// 使い方: node scripts/diagTrend.mjs [--split 2026-11-25] [--days 14] [--db ./data/trader.db]
//   --split: この日時 (UTC) の前と後で比べる。既定は 2026-11-25 (11/23〜24 の改善: ミームの short_ema_trend の観測専用・
//            建値ストップ・発注前の見積もりのコスト・trend_4h の追加・mid_trend_follow の観測専用 を入れた後)
//   --days: 日ごとの表を出す日数 (既定 14)
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const db = new DatabaseSync(opt("--db") ?? "./data/trader.db", { readOnly: true });
const split = Date.parse(opt("--split") ?? "2026-11-25T00:00:00Z");
if (!Number.isFinite(split)) throw new Error("--split の日時が読めません (例 2026-11-25 / 2026-11-25T03:00:00Z)");
const days = Number(opt("--days") ?? 14);
const now = Date.now();
const since = Math.min(split - 7 * 86400e3, now - days * 86400e3);

const fin = (x) => typeof x === "number" && Number.isFinite(x);
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const sd = (a) => {
  if (a.length < 2) return NaN;
  const m = avg(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};
const fx = (x, d = 2) => (fin(x) ? (x >= 0 ? "+" : "") + x.toFixed(d) : "-");
const pct = (x) => (fin(x) ? (x * 100).toFixed(0) + "%" : "-");
const pf = (rs) => {
  const g = rs.filter((r) => r > 0).reduce((s, r) => s + r, 0);
  const l = -rs.filter((r) => r < 0).reduce((s, r) => s + r, 0);
  return l > 0 ? (g / l).toFixed(2) : g > 0 ? "∞" : "-";
};
const sum = (a) => a.reduce((s, x) => s + x, 0);
const pad = (s, n) => {
  s = String(s);
  let w = 0;
  for (const ch of s) w += ch.charCodeAt(0) > 0xff ? 2 : 1;
  return s + " ".repeat(Math.max(0, n - w));
};
const lp = (s, n) => " ".repeat(Math.max(0, n - String(s).length)) + s;
const day = (ts) => new Date(ts).toISOString().slice(0, 10);
const jst = (ts) => new Date(ts + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ") + " JST";

const trades = db
  .prepare("SELECT data FROM trades WHERE mode='paper' AND exitTs>=? ORDER BY exitTs")
  .all(since)
  .map((r) => JSON.parse(r.data))
  .filter((t) => !t.learningExcluded && fin(Number(t.rMultiple)))
  .map((t) => ({ t, R: Number(t.rMultiple), usd: /\/USDC?$/.test(t.symbol) ? Number(t.netPnl) : NaN }));

console.log(`=== 改善の傾向 (paper) / 比較の区切り ${jst(split)} ===`);
console.log("R = 当初リスク比 (1R = 損切りまでの損失)。PF = 勝ちの R の合計 ÷ 負けの R の合計 (1 を超えればプラス)。\n");

// ───────── 前後の比較 ─────────
const before = trades.filter((x) => x.t.entryTs < split);
const after = trades.filter((x) => x.t.entryTs >= split);
const line = (name, g) =>
  g.length
    ? `${pad(name, 34)} ${lp(g.length, 4)} ${lp(pct(g.filter((x) => x.R > 0).length / g.length), 5)} ${lp(fx(avg(g.map((x) => x.R))), 7)} ${lp(fx(sum(g.map((x) => x.R)), 1), 7)} ${lp(pf(g.map((x) => x.R)), 5)} ${lp(fx(sum(g.map((x) => x.usd).filter(fin)), 2), 9)}`
    : `${pad(name, 34)}    0`;
const head = () => console.log(`${pad("", 34)} ${lp("件", 4)} ${lp("勝率", 5)} ${lp("平均R", 7)} ${lp("合計R", 7)} ${lp("PF", 5)} ${lp("損益USDC", 9)}`);
console.log("--- 区切りの前と後 (エントリーした時刻で分ける) ---");
head();
console.log(line(`前 (${day(since)} 〜)`, before));
console.log(line(`後 (〜 ${day(now)})`, after));
const rb = before.map((x) => x.R), ra = after.map((x) => x.R);
if (rb.length >= 5 && ra.length >= 5) {
  // Welch の t (平均 R の差が偶然の範囲か。|t| ≥ 2 くらいで「差がありそう」、それ未満は判断できない)
  const t = (avg(ra) - avg(rb)) / Math.sqrt(sd(ra) ** 2 / ra.length + sd(rb) ** 2 / rb.length);
  console.log(`平均 R の差 ${fx(avg(ra) - avg(rb))}R / Welch の t = ${fx(t)} → ${Math.abs(t) >= 2 ? "偶然とは考えにくい差" : "まだ偶然の範囲 (件数を増やして再確認)"}`);
} else console.log("前後どちらかが 5 件未満のため、差の検定はしません");

// ───────── 戦略 × 資産クラス の前後 ─────────
console.log("\n--- 戦略 × 資産クラス (前 → 後) ---");
const keys = [...new Set(trades.map((x) => `${x.t.strategyId}|${x.t.assetClass}`))].sort();
console.log(`${pad("", 34)} ${pad("前: 件 / 勝率 / 平均R / 合計R", 34)} 後: 件 / 勝率 / 平均R / 合計R`);
const cell = (g) => (g.length ? `${g.length} / ${pct(g.filter((x) => x.R > 0).length / g.length)} / ${fx(avg(g.map((x) => x.R)))} / ${fx(sum(g.map((x) => x.R)), 1)}` : "-");
for (const k of keys) {
  const f = (x) => `${x.t.strategyId}|${x.t.assetClass}` === k;
  console.log(`${pad(k, 34)} ${pad(cell(before.filter(f)), 34)} ${cell(after.filter(f))}`);
}

// ───────── 決済理由 (後) ─────────
console.log("\n--- 区切りの後の決済理由 ---");
head();
const reasons = new Map();
for (const x of after) {
  const k = x.t.exitReason + (x.t.breakevenStopExit ? " (建値ストップ)" : x.t.thesisStopExit ? " (読みの保護)" : "");
  if (!reasons.has(k)) reasons.set(k, []);
  reasons.get(k).push(x);
}
for (const [k, g] of [...reasons.entries()].sort((a, b) => b[1].length - a[1].length)) console.log(line(k, g));

// ───────── 日ごと ─────────
console.log(`\n--- 日ごと (UTC。直近 ${days} 日) ---`);
const eq = db.prepare("SELECT ts, equity FROM equity WHERE mode='paper' AND ts>=? ORDER BY ts").all(now - days * 86400e3);
const eqByDay = new Map();
for (const e of eq) eqByDay.set(day(e.ts), e.equity);
console.log(`${pad("日付", 12)} ${lp("件", 4)} ${lp("勝率", 5)} ${lp("平均R", 7)} ${lp("合計R", 7)} ${lp("累計R", 7)} ${lp("日末の評価額(円)", 16)}`);
let cum = 0;
for (let d = now - (days - 1) * 86400e3; d <= now; d += 86400e3) {
  const k = day(d);
  const g = trades.filter((x) => day(x.t.exitTs) === k);
  cum += sum(g.map((x) => x.R));
  const mark = Date.parse(k + "T00:00:00Z") <= split && split < Date.parse(k + "T00:00:00Z") + 86400e3 ? " ← 区切り" : "";
  console.log(
    `${pad(k, 12)} ${lp(g.length, 4)} ${lp(g.length ? pct(g.filter((x) => x.R > 0).length / g.length) : "-", 5)} ${lp(g.length ? fx(avg(g.map((x) => x.R))) : "-", 7)} ${lp(fx(sum(g.map((x) => x.R)), 1), 7)} ${lp(fx(cum, 1), 7)} ${lp(eqByDay.has(k) ? Math.round(eqByDay.get(k)).toLocaleString() : "-", 16)}${mark}`,
  );
}

// ───────── 直近の流れ (20 件ずつの平均 R) ─────────
console.log("\n--- 直近の流れ: 決済順に 20 件ずつの平均 R (古い → 新しい) ---");
const chunks = [];
for (let i = 0; i < trades.length; i += 20) chunks.push(trades.slice(i, i + 20));
console.log(chunks.map((c) => `${day(c[0].t.exitTs).slice(5)}〜 ${c.length}件 ${fx(avg(c.map((x) => x.R)))}R`).join(" | ") || "取引なし");

// ───────── 止めた・見送った判断は正しかったか (区切りの後の仮想トレード) ─────────
const shadows = db
  .prepare("SELECT data FROM shadow_trades WHERE mode='paper' AND exitTs>=?")
  .all(split)
  .map((r) => JSON.parse(r.data))
  .filter((s) => fin(Number(s.netR)) && s.entryTs >= split);
console.log(`\n--- 区切りの後の仮想トレード (発注しなかったシグナルが実際どうなったか) ${shadows.length} 件 ---`);
console.log("平均R がマイナスなら「止めて正解」。プラスが続くものは止めすぎの可能性。");
const sg = new Map();
for (const s of shadows) {
  const reason = String(s.reason).replace(/[0-9.]+/g, "#");
  const k = `${reason.startsWith("observe_only") ? "観測専用" : reason.startsWith("risk:") ? "リスク管理で見送り" : reason.startsWith("strategy_filter") ? "戦略のフィルター" : reason.slice(0, 16)} / ${s.strategyId}|${s.assetClass}`;
  if (!sg.has(k)) sg.set(k, []);
  sg.get(k).push(Number(s.netR));
}
console.log(`${pad("理由 / 戦略|資産クラス", 52)} ${lp("件", 5)} ${lp("勝率", 5)} ${lp("平均R", 7)} ${lp("合計R", 8)}`);
for (const [k, rs] of [...sg.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 15)) {
  console.log(`${pad(k, 52)} ${lp(rs.length, 5)} ${lp(pct(rs.filter((r) => r > 0).length / rs.length), 5)} ${lp(fx(avg(rs)), 7)} ${lp(fx(sum(rs), 1), 8)}`);
}

// ───────── trend_4h の状況 ─────────
const t4 = trades.filter((x) => x.t.strategyId === "trend_4h");
const t4audit = db.prepare("SELECT COUNT(*) n FROM audit WHERE ts>=? AND type LIKE 'risk.reject' AND data LIKE '%trend_4h%'").get(split);
console.log(`\n--- trend_4h: 決済済み ${t4.length} 件${t4.length ? ` / 合計 ${fx(sum(t4.map((x) => x.R)), 1)}R` : ""} / 区切りの後のリスク管理の見送り ${t4audit?.n ?? 0} 件 ---`);
console.log("(4 時間足の戦略は 1 件の保有が数日になるので、件数が増えるまで数週間かかります。保有中の建玉は npm run status で確認)");
