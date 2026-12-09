// 診断スクリプト (scripts/diag*.mjs) の共通ヘルパー。すべて読み取り専用で、DB を書き換えない。
// 出力の書式はスクリプトごとに違うので、似た関数は別名で残している (fx / fxPlain / fxSpaced、avg / avgFinite、sum / sumFinite)。
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_DB = "./data/trader.db";

// ───────── 引数・DB ─────────
/** `--name 値` の値を返す opt(name) を作る。無ければ undefined */
export const makeOpt = (args) => (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
/** DB を読み取り専用で開く (無ければ例外) */
export const openDbAt = (path) => new DatabaseSync(path, { readOnly: true });
/** `--db <パス>` (既定 ./data/trader.db) の DB を読み取り専用で開く */
export const openDb = (args) => openDbAt(makeOpt(args)("--db") ?? DEFAULT_DB);
/** kv テーブルの値 (JSON) を読む。無ければ undefined */
export const readKv = (db, key) => {
  const r = db.prepare("SELECT value FROM kv WHERE key=?").get(key);
  return r ? JSON.parse(r.value) : undefined;
};
/** paper の決済済み取引 (exitTs ≥ since、決済順)。学習から除外した記帳上の決済 (learningExcluded) は除く */
export const loadPaperTrades = (db, since) =>
  db
    .prepare("SELECT data FROM trades WHERE mode='paper' AND exitTs>=? ORDER BY exitTs")
    .all(since)
    .map((r) => JSON.parse(r.data))
    .filter((t) => !t.learningExcluded);

// ───────── 数値 ─────────
export const fin = (x) => typeof x === "number" && Number.isFinite(x);
/** 平均 (空は NaN。NaN を含むと NaN) */
export const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
/** 有限の値だけの平均 */
export const avgFinite = (a) => {
  const v = a.filter(Number.isFinite);
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : NaN;
};
export const sum = (a) => a.reduce((s, x) => s + x, 0);
/** 有限の値だけの合計 */
export const sumFinite = (a) => a.filter(Number.isFinite).reduce((s, x) => s + x, 0);

// ───────── 書式 ─────────
/** 符号付き (+1.00 / -1.00)。非有限は "-" */
export const fx = (x, d = 2) => (fin(x) ? (x >= 0 ? "+" : "") + x.toFixed(d) : "-");
/** 符号なし (正は先頭に何も付けない)。非有限は "-" */
export const fxPlain = (x, d = 2) => (fin(x) ? x.toFixed(d) : "-");
/** 正は先頭に空白 (桁を揃える)。非有限は "   -" */
export const fxSpaced = (x, d = 2) => (Number.isFinite(x) ? (x >= 0 ? " " : "") + x.toFixed(d) : "   -");
export const pct = (x) => (fin(x) ? (x * 100).toFixed(0) + "%" : "-");
/** プロフィットファクター (勝ちの合計 ÷ 負けの合計) */
export const pf = (rs) => {
  const g = rs.filter((r) => r > 0).reduce((s, r) => s + r, 0);
  const l = -rs.filter((r) => r < 0).reduce((s, r) => s + r, 0);
  return l > 0 ? (g / l).toFixed(2) : g > 0 ? "∞" : "-";
};
/** 右側を空白で埋める (全角は幅 2 で数える) */
export const pad = (s, n) => {
  s = String(s);
  let w = 0;
  for (const ch of s) w += ch.charCodeAt(0) > 0xff ? 2 : 1;
  return s + " ".repeat(Math.max(0, n - w));
};
/** 左側を空白で埋める (文字数で数える) */
export const lpad = (s, n) => " ".repeat(Math.max(0, n - String(s).length)) + s;
export const day = (ts) => new Date(ts).toISOString().slice(0, 10);
