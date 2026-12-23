import Link from "next/link";
import { GateMarks, GateNote, GateScreen } from "niho-docs-ui/shell/gate";
import type { GoogleDocsConnection } from "@/google-docs/gateway";
import { googleDocsConnectPath } from "@/lib/google-docs-paths";
import { GateFrame } from "./GateFrame";

/**
 * Google ドキュメントへの書き出しの接続の案内（枠の外。`/google-docs/connect`）。
 *
 * つながりを持つのは NIHO 側で、editor は状態を見せて入口を出すだけ（設計 §5・§6）。JavaScript は要らない
 * （「接続する」「接続をやめる」はどちらも同じ origin への form。token はブラウザに渡らない）。
 */
export function GoogleDocsConnectView(props: {
  /** 読めなかったときは null（方式が閉じている・NIHO の API を呼べない）。 */
  connection: GoogleDocsConnection | null;
  /** 直前の失敗の短い code。 */
  error: string | null;
  /** 書き出そうとしていたページへ戻る path（`/` なら出さない）。 */
  returnTo: string;
}) {
  const { connection, error, returnTo } = props;
  const query = returnTo === "/" ? "" : `?next=${encodeURIComponent(returnTo)}`;
  const connected = connection?.status === "CONNECTED";
  // 混み合いだけは、同じ画面を開き直すと直っていることがある（ほかの理由は、開き直しても変わらない）
  const retry = connection === null && error === "temporarily_unavailable";
  const account = connection?.connectedEmail || "Google アカウント";
  const back = (tone: "primary" | "outline" | "quiet") =>
    returnTo !== "/" && <Link className={`es-gate-btn es-gate-btn--${tone}`} href={returnTo}>ページへ戻る</Link>;
  return (
    <GateFrame>
      <GateScreen visual={<GateMarks marks={["editor", "document"]} />} title="Google ドキュメントと接続">
        {error !== null && (
          <GateNote tone="danger" alert>
            {MESSAGES[error] ?? "Google ドキュメントにつなげませんでした。しばらくしてから、もう一度お試しください。"}
          </GateNote>
        )}
        {connection === null && (
          <>
            {error === null && <p>この editor では、まだ Google ドキュメントへ書き出せません。</p>}
            {(retry || returnTo !== "/") && (
              <div className="es-gate-acts">
                {retry && <a className="es-gate-btn es-gate-btn--primary" href={googleDocsConnectPath(returnTo === "/" ? null : returnTo)}>もう一度確認</a>}
                {back(retry ? "quiet" : "outline")}
              </div>
            )}
          </>
        )}
        {connection !== null && !connected && (
          <>
            <p>一度つなぐと、ページを Google ドキュメントに書き出せます。</p>
            <div className="es-gate-acts">
              <form method="post" action={`/api/google-docs/connect${query}`}>
                <button className="es-gate-btn es-gate-btn--primary" type="submit">接続する</button>
              </form>
              {back("quiet")}
            </div>
          </>
        )}
        {connected && (
          <>
            <div className="es-gate-account">
              <i aria-hidden="true">{[...account][0]}</i>
              <span>{account}</span>
              <em>接続中</em>
            </div>
            <p>ページの「…」から「Google ドキュメントへ」を選ぶと、このアカウントのドライブに文書ができます。</p>
            <div className="es-gate-acts">
              {back("primary")}
              <form method="post" action={`/api/google-docs/disconnect?redirect=1${query ? `&${query.slice(1)}` : ""}`}>
                <button className="es-gate-btn es-gate-btn--quiet es-gate-btn--danger" type="submit">接続をやめる</button>
              </form>
            </div>
          </>
        )}
      </GateScreen>
    </GateFrame>
  );
}

/** 失敗の code ごとの一言（値・内部の情報は出さない）。 */
const MESSAGES: Readonly<Record<string, string>> = {
  google_docs_unavailable: "Google ドキュメントへの書き出しは、まだ使えません。",
  app_not_allowed: "NIHO 側の許可を待っています。",
  temporarily_unavailable: "いまは混み合っています。少し待ってから、もう一度お試しください。",
  signed_out: "ログインし直してください。",
  drive_reconnect_required: "つなぎ直してください。",
  drive_not_connected: "まだつながっていません。",
};
