import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import NotFound from "./not-found";
import SharedPageNotFound from "./s/[token]/not-found";

vi.mock("next/link", () => ({
  default: ({ href, className, children }: { href: string; className?: string; children: ReactNode }) => <a className={className} href={href}>{children}</a>,
}));

describe("404 の画面", () => {
  it("ページが無いのか見られないのかを見分けさせず、一覧へ戻れる", () => {
    const html = renderToStaticMarkup(<NotFound />);
    expect(html).toContain("<h1>ページが見つかりません</h1><p>URL が違うか、このアカウントでは見られないページです。</p>");
    expect(html).toContain('<a class="es-gate-btn es-gate-btn--outline" href="/">ページの一覧へ</a>');
  });

  it("共有リンクの 404 は、editor の一覧へ案内しない（ログインしていない人が見る）", () => {
    const html = renderToStaticMarkup(<SharedPageNotFound />);
    expect(html).toContain("<h1>ページが見つかりません</h1><p>このリンクではページを見られません。共有した人に確かめてください。</p>");
    expect(html).not.toMatch(/<a |<button|href=/);
  });
});
