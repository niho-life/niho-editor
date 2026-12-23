import type { ReactNode } from "react";
import { GateMarks, GateScreen, MarkPaths } from "./gate";
import { MARKS } from "./marks";

export type LoginScreenProps = {
  /** 入る先。写真（`/photo`）のログインでは、絵と見出しを写真のものにする。 */
  app?: "editor" | "photo";
  /** 見出しの下の知らせ（ログインできなかった・確認できなかった）。GateNote を渡す。 */
  notice?: ReactNode;
  /** 渡すと「もう一度確認」を主ボタンにして、ログインはその下の選択肢にする。 */
  onRetry?: () => void;
  /** 「NIHO アカウントで続ける」。 */
  onLogin: () => void;
};

/** ログイン（枠の外。モック editor-login-connect-v1）。パスワードは持たない（NIHO アカウントで続ける）。 */
export function LoginScreen({ app = "editor", notice, onRetry, onLogin }: LoginScreenProps) {
  return (
    <GateScreen visual={<GateMarks marks={[app]} />} title={`NIHO ${app} にログイン`} foot data-editor-login>
      {notice}
      <div className="es-gate-acts">
        {onRetry && (
          <button type="button" className="es-gate-btn es-gate-btn--primary" onClick={onRetry}>
            もう一度確認
          </button>
        )}
        <button type="button" className={`es-gate-btn es-gate-btn--${onRetry ? "outline" : "primary"}`} onClick={onLogin}>
          <span className="es-gate-btn-mark" aria-hidden="true">
            <svg viewBox={MARKS.niho.viewBox} focusable="false">
              <MarkPaths name="niho" />
            </svg>
          </span>
          NIHO アカウントで続ける
        </button>
      </div>
    </GateScreen>
  );
}
