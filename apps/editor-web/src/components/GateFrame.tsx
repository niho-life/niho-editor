import type { ReactNode } from "react";
import "niho-ui/styles/tokens.css";
import "niho-ui/styles/editor-tokens.css";
import "niho-docs-ui/styles/tokens.css";
import "niho-docs-ui/styles/gate.css";

/**
 * 枠の外の画面（ログイン・接続の許可・Google ドキュメントの接続・404）の外側。画面いっぱいに置き、色の token と gate.css を読む。
 * 中身は niho-docs-ui/shell/gate の GateScreen。"use client" を付けない（404 などの server component からも使う）。
 */
export function GateFrame({ children }: { children: ReactNode }) {
  return (
    <div data-docs-app-root="" data-docs-shared-ui="" style={{ position: "fixed", inset: 0 }}>
      {children}
    </div>
  );
}
