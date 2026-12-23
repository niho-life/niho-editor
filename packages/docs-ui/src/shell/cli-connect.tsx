import { useEffect, useRef, type ReactNode } from "react";

export type CliConnectScreenProps = {
  /** 確認番号（`XXXX-XXXX`）。ターミナルに出ている番号と同じはずのもの。 */
  code: string;
  /** 許可したあと（番号とボタンの代わりに、終わったことだけを出す）。 */
  done: boolean;
  /** 送っている間（押しても何も起きない）。 */
  busy: boolean;
  /** 許可できなかったときの一言。 */
  error: ReactNode;
  onApprove: () => void;
};

/**
 * CLI（Codex・Claude Code が使う `niho-editor`）のログインを許可する画面（docs/architecture/editor-cli.md §2）。枠の外に出す。
 * 押せるのは「許可」だけ。やめるときは画面を閉じればよい（許可の前は何も残らない）。
 */
export function CliConnectScreen({ code, done, busy, error, onApprove }: CliConnectScreenProps) {
  const result = useRef<HTMLParagraphElement>(null);
  // 押したボタンが消えるので、フォーカスを結果の文へ移す（読み上げも、そこから続く）
  useEffect(() => {
    if (done) result.current?.focus();
  }, [done]);
  return (
    <div className="es-root es-root--scroll" data-editor-cli-connect>
      <div className="es-split">
        <div className="es-split-ph" aria-hidden="true" />
        <div className="es-split-r">
          <header className="es-lg-brand">
            <span className="es-lg-mark" aria-hidden="true">
              N
            </span>
            <span>
              NIHO <span>editor</span>
            </span>
          </header>
          <main className="es-split-box">
            <h1>接続を許可</h1>
            {done ? (
              <p ref={result} role="status" tabIndex={-1}>
                許可しました。この画面は閉じて構いません。
              </p>
            ) : (
              <>
                <p>Codex・Claude Code などの AI が、あなたの全ページを読み、ページを作り、直せるようになります。削除・公開・共有はできません。</p>
                <dl className="es-cli-code">
                  <dt>確認番号</dt>
                  <dd>{code}</dd>
                </dl>
                <p>ターミナルか AI の返答に出ている番号と、同じか確かめてください。</p>
                <p>
                  <b>自分で始めた覚えがなければ、許可しないでください。</b>
                </p>
                {error && (
                  <p role="alert" className="es-danger">
                    {error}
                  </p>
                )}
                <button type="button" className={busy ? "es-btn es-btn--primary es-btn--lg es-btn--busy" : "es-btn es-btn--primary es-btn--lg"} aria-disabled={busy || undefined} onClick={() => !busy && onApprove()}>
                  許可
                </button>
              </>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
