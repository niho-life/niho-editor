import { useEffect, useRef, type ReactNode } from "react";
import { GateIcon, GateMarks, GateNote, GateResult, GateScreen } from "./gate";

export type CliConnectScreenProps = {
  /** 確認番号（`XXXX-XXXX`）。ターミナルに出ている番号と同じはずのもの。 */
  code: string;
  /** 許可するアカウントの名前（分からなければ出さない）。 */
  account?: string | null;
  /** ask: 聞いている ／ sending: 送っている（どのボタンも押せない） ／ done: 許可した ／ denied: 許可しなかった。 */
  step: "ask" | "sending" | "done" | "denied";
  /** 許可できなかったときの一言。 */
  error: ReactNode;
  onApprove: () => void;
  onDeny: () => void;
  /** 許可しなかったあとの「確認に戻る」。 */
  onBack: () => void;
  /** 設定の「AI との接続」（一覧と切断）。 */
  manageHref: string;
};

/**
 * CLI（Codex・Claude Code が使う `niho-editor`）のログインを許可する画面（docs/architecture/editor-cli.md §2）。枠の外に出す。
 * 「許可しない」は結果の画面に替わるだけで、何も送らない（許可の前は何も残っていない）。
 */
export function CliConnectScreen({ code, account, step, error, onApprove, onDeny, onBack, manageHref }: CliConnectScreenProps) {
  const view = step === "done" || step === "denied" ? step : "ask";
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(view);
  // 押したボタンが消えるので、フォーカスを替わった画面の見出しへ移す（読み上げも、そこから続く）。開いた直後は動かさない
  useEffect(() => {
    if (shown.current === view) return;
    shown.current = view;
    heading.current?.focus();
  }, [view]);

  if (view !== "ask") {
    const done = view === "done";
    return (
      <GateScreen visual={<GateResult tone={done ? "done" : "off"} />} data-editor-cli-connect>
        <div role="status">
          <h1 ref={heading} tabIndex={-1}>
            {done ? "許可しました" : "許可しませんでした"}
          </h1>
          <p>{done ? "この画面を閉じて、ターミナルか AI の画面に戻ってください。" : "AI は接続されていません。この画面は閉じて構いません。"}</p>
        </div>
        <div className="es-gate-acts">
          {done ? (
            <a className="es-gate-btn es-gate-btn--outline" href={manageHref}>
              AI との接続を見る
            </a>
          ) : (
            <button type="button" className="es-gate-btn es-gate-btn--outline" onClick={onBack}>
              確認に戻る
            </button>
          )}
        </div>
      </GateScreen>
    );
  }

  // 送っている間も disabled にしない（押したボタンからフォーカスが外れるため。aria-disabled で示し、押しても何もしない）
  const sending = step === "sending";
  return (
    <GateScreen visual={<GateMarks marks={["terminal", "editor"]} />} data-editor-cli-connect>
      <h1 ref={heading} tabIndex={-1}>
        AI との接続を許可
      </h1>
      <p>Codex・Claude Code などの AI が、あなたの全ページを使えるようになります。</p>
      <ul className="es-gate-list">
        <li>
          <GateIcon name="ok" />
          読む・作る・直す
        </li>
        <li className="es-gate-list-no">
          <GateIcon name="x" />
          削除・公開・共有はできません
        </li>
      </ul>
      <div className="es-gate-code">
        <dl>
          <dt>確認番号</dt>
          <dd>{code}</dd>
        </dl>
        <p>ターミナルか AI の返答の番号と同じか確認</p>
      </div>
      <GateNote tone="warn">自分で始めた覚えがなければ、許可しないでください。</GateNote>
      {error && (
        <GateNote tone="danger" alert>
          {error}
        </GateNote>
      )}
      <div className="es-gate-acts es-gate-acts--two">
        <button type="button" className="es-gate-btn es-gate-btn--outline" aria-disabled={sending || undefined} onClick={() => !sending && onDeny()}>
          許可しない
        </button>
        <button type="button" className="es-gate-btn es-gate-btn--primary" aria-disabled={sending || undefined} onClick={() => !sending && onApprove()}>
          許可する
        </button>
      </div>
      {account && <p className="es-gate-account-note">{account} のアカウントで許可します</p>}
    </GateScreen>
  );
}
