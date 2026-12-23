import type { ReactNode } from "react";
import { MARKS, type MarkName } from "./marks";

/*
 * 枠の外の画面（ログイン・接続の許可・行き止まり）の部品。どれも「中央の 1 枚のカード」にそろえる（モック editor-login-connect-v1）。
 * hook を使わないので、server component からもそのまま使える（./index や hook を使うファイルを import しない）。
 * スタイルは niho-docs-ui/styles/gate.css だけで完結する（shell.css は要らない）。読むのは呼ぶ側。
 * ボタンは class で当てる（`es-gate-btn` ＋ `--primary` / `--outline` / `--quiet` / `--danger`。a にも button にも使える）。並びは `es-gate-acts`（`--two` で 2 列）。
 */

/** MARKS の絵の中身（svg の中に置く）。 */
export function MarkPaths({ name }: { name: MarkName }) {
  return (
    <>
      {MARKS[name].paths.map(({ d, fill, stroke, strokeWidth, transform }) =>
        stroke ? (
          <path key={d} d={d} fill="none" stroke={stroke} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" transform={transform} />
        ) : (
          <path key={d} d={d} fill={fill} transform={transform} />
        ),
      )}
    </>
  );
}

const ICONS = {
  ok: <path d="M5 12.5 10 17.5 19.5 7" />,
  x: <path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5" />,
  warn: <path d="M12 4 21 19.5H3ZM12 10v4.5M12 17v.1" />,
  danger: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5.5M12 16.4v.1" />
    </>
  ),
} as const;

/** カードの中の線画（飾り。意味は隣の文が持つ）。大きさと線の太さは置く場所の CSS が決める。 */
export function GateIcon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {ICONS[name]}
    </svg>
  );
}

/** 地が白い絵（NIHO の小石と、つなぐ先の文書）。ほかは淡い砂色のタイルに置く。 */
const WHITE: ReadonlySet<MarkName> = new Set(["niho", "document"]);

/** 角丸のタイルに載せた絵（飾り。名前は見出しや文が持つ）。 */
export function GateMark({ name, large = false }: { name: MarkName; large?: boolean }) {
  return (
    <span className={`es-gate-mark${WHITE.has(name) ? " es-gate-mark--white" : ""}${large ? " es-gate-mark--lg" : ""}`} aria-hidden="true">
      <svg viewBox={MARKS[name].viewBox} focusable="false">
        <MarkPaths name={name} />
      </svg>
    </span>
  );
}

/** カードの頭の絵。1 つなら大きいタイル、2 つなら「タイル ••• タイル」（つなぐ・移動する）。`moving` で点が動く（動きを減らす設定では動かない）。 */
export function GateMarks({ marks: [from, to], moving = false }: { marks: readonly [MarkName] | readonly [MarkName, MarkName]; moving?: boolean }) {
  if (!to) return <GateMark name={from} large />;
  return (
    <div className={moving ? "es-gate-marks es-gate-marks--moving" : "es-gate-marks"} aria-hidden="true">
      <GateMark name={from} />
      <span className="es-gate-dots">
        <i />
        <i />
        <i />
      </span>
      <GateMark name={to} />
    </div>
  );
}

/** 終わったことの印（✓ 済んだ ／ ✕ しなかった）。飾りで、結果は見出しの文が言う。 */
export function GateResult({ tone }: { tone: "done" | "off" }) {
  return (
    <div className={`es-gate-result es-gate-result--${tone}`} aria-hidden="true">
      <GateIcon name={tone === "done" ? "ok" : "x"} />
    </div>
  );
}

/** カードの中の知らせ（アイコン＋文）。`alert` は出たときに読み上げる（role は文を直接持つ要素に付ける）。 */
export function GateNote({ tone, alert = false, children }: { tone: "danger" | "warn"; alert?: boolean; children: ReactNode }) {
  return (
    <div className={`es-gate-note es-gate-note--${tone}`}>
      <GateIcon name={tone} />
      <span role={alert ? "alert" : undefined}>{children}</span>
    </div>
  );
}

export type GateScreenProps = {
  /** カードの頭（GateMarks か GateResult）。 */
  visual: ReactNode;
  /** 見出し（h1）。フォーカスを移す画面は、渡さずに children の先頭へ自分で h1 を置く。 */
  title?: ReactNode;
  /** 面と枠を出さない（すぐ次へ移る「移動しています」）。 */
  bare?: boolean;
  /** 下の「© NIHO / niho.life」。 */
  foot?: boolean;
  children?: ReactNode;
  readonly [data: `data-${string}`]: string | boolean | undefined;
};

/** 枠の外の 1 画面。高さは置いた場所に従い、はみ出したら中でスクロールする。 */
export function GateScreen({ visual, title, bare = false, foot = false, children, ...data }: GateScreenProps) {
  return (
    <div className="es-gate" {...data}>
      <main className={bare ? "es-gate-card es-gate-card--bare" : "es-gate-card"}>
        {visual}
        {title && <h1>{title}</h1>}
        {children}
      </main>
      {foot && (
        <footer className="es-gate-foot">
          <span>© NIHO</span>
          <a href="https://niho.life">niho.life</a>
        </footer>
      )}
    </div>
  );
}
