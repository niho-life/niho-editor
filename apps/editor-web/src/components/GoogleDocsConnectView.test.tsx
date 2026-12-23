import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { GoogleDocsConnection } from "@/google-docs/gateway";
import { GoogleDocsConnectView } from "./GoogleDocsConnectView";

vi.mock("next/link", () => ({
  default: ({ href, className, children }: { href: string; className?: string; children: ReactNode }) => <a className={className} href={href}>{children}</a>,
}));

/** 接続の案内（`/google-docs/connect`）。JavaScript を使わず form だけで接続・解除できること。 */

const CONNECTED: GoogleDocsConnection = { status: "CONNECTED", connectedEmail: "person@example.test", reason: null };
const DISCONNECTED: GoogleDocsConnection = { status: "DISCONNECTED", connectedEmail: null, reason: null };
const PAGE = "/p/6f1d0d7c-6f6c-4c39-9a52-6a1f3b1c0d11";

/** ボタンとリンクの [見た目, 文字]（並びのまま）。 */
const actions = (html: string) =>
  [...html.matchAll(/<(?:button|a) class="es-gate-btn ([^"]+)"[^>]*>([^<]*)</g)].map(([, tone, text]) => [tone!.replaceAll("es-gate-btn--", ""), text]);

const render = (props: Parameters<typeof GoogleDocsConnectView>[0]) => renderToStaticMarkup(<GoogleDocsConnectView {...props} />);

describe("Google ドキュメントの接続の案内", () => {
  it("未接続なら「接続する」の form を出し、戻り先を付ける", () => {
    const html = render({ connection: DISCONNECTED, error: null, returnTo: PAGE });
    expect(html).toContain(`action="/api/google-docs/connect?next=${encodeURIComponent(PAGE)}"`);
    expect(html).toContain('method="post"');
    expect(html).toContain("接続する");
    expect(html).toContain(`href="${PAGE}"`);
    expect(actions(html)).toEqual([["primary", "接続する"], ["quiet", "ページへ戻る"]]);
  });

  it("接続中なら相手のアカウントと「接続をやめる」を出す", () => {
    const html = render({ connection: CONNECTED, error: null, returnTo: PAGE });
    expect(html).toContain('<i aria-hidden="true">p</i><span>person@example.test</span><em>接続中</em>');
    expect(html).toContain(`action="/api/google-docs/disconnect?redirect=1&amp;next=${encodeURIComponent(PAGE)}"`);
    expect(actions(html)).toEqual([["primary", "ページへ戻る"], ["quiet danger", "接続をやめる"]]);
  });

  it("接続中でもアカウントが分からないときは、名前の代わりに「Google アカウント」と出す", () => {
    const html = render({ connection: { ...CONNECTED, connectedEmail: null }, error: null, returnTo: "/" });
    expect(html).toContain('<i aria-hidden="true">G</i><span>Google アカウント</span>');
    expect(html).not.toMatch(/null|undefined/);
    expect(actions(html)).toEqual([["quiet danger", "接続をやめる"]]);
  });

  it("戻り先が無ければ戻るリンクを出さない", () => {
    const html = render({ connection: DISCONNECTED, error: null, returnTo: "/" });
    expect(html).toContain('action="/api/google-docs/connect"');
    expect(html).not.toContain("ページへ戻る");
  });

  it("使えないときは入口を出さない", () => {
    const html = render({ connection: null, error: "google_docs_unavailable", returnTo: "/" });
    expect(html).toContain("まだ使えません");
    expect(html).not.toContain("<form");
    expect(actions(html)).toEqual([]);
    expect(actions(render({ connection: null, error: "google_docs_unavailable", returnTo: PAGE }))).toEqual([["outline", "ページへ戻る"]]);
    expect(render({ connection: null, error: null, returnTo: "/" })).toContain("まだ Google ドキュメントへ書き出せません");
  });

  it("混み合っているときだけ「もう一度確認」を出し、戻り先を付けて同じ画面を開き直す", () => {
    const html = render({ connection: null, error: "temporarily_unavailable", returnTo: PAGE });
    expect(actions(html)).toEqual([["primary", "もう一度確認"], ["quiet", "ページへ戻る"]]);
    expect(html).toContain(`href="/google-docs/connect?next=${encodeURIComponent(PAGE)}"`);
    expect(render({ connection: null, error: "temporarily_unavailable", returnTo: "/" })).toContain('href="/google-docs/connect">もう一度確認');
    for (const error of ["app_not_allowed", "signed_out", "something_new"]) expect(render({ connection: null, error, returnTo: PAGE })).not.toContain("もう一度確認");
    // つながりを読めているなら「接続する」でやり直せる
    expect(render({ connection: DISCONNECTED, error: "temporarily_unavailable", returnTo: PAGE })).not.toContain("もう一度確認");
  });

  it("失敗の code を一言にする（知らない code も黙らない）", () => {
    const of = (error: string) => render({ connection: DISCONNECTED, error, returnTo: "/" });
    expect(of("app_not_allowed")).toContain("NIHO 側の許可を待っています");
    expect(of("temporarily_unavailable")).toContain("混み合っています");
    expect(of("drive_reconnect_required")).toContain("つなぎ直してください");
    expect(of("something_new")).toContain("しばらくしてから");
    expect(of("app_not_allowed")).toContain('role="alert"');
  });

  it("code をそのまま画面に出さない（内部の名前を見せない）", () => {
    for (const error of ["google_docs_unavailable", "app_not_allowed", "signed_out", "something_new"]) {
      expect(render({ connection: DISCONNECTED, error, returnTo: "/" })).not.toContain(error);
    }
  });
});
