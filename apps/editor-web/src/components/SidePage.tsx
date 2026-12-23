"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ShellSidePane } from "niho-docs-ui/shell";
import { useAiGray } from "@/lib/ai-gray";
import { usePageWatch, watchFailure } from "@/lib/page-watch";
import { PageRequestError, checkPageRequest, readPageRequest, type ConflictPage } from "@/lib/pages-client";
import { ReadOnlyBody } from "./ReadOnlyBody";

type SideState = { status: "loading" } | { status: "ready"; page: ConflictPage } | { status: "missing" } | { status: "error" };

export const SIDE_PAGE_TEXT = {
  loading: "読み込んでいます…",
  missing: "このページは開けません。ゴミ箱に入れたか、見られないページです。",
  error: "読み込めませんでした。",
  retry: "もう一度",
} as const;

/**
 * 右に並べたページ（設計 §5.5。読むだけ）。既存の `GET /api/pages/{id}` で読み、同じ schema の読み取り専用の本文で描く。
 * 題名は本文の先頭に 1 か所（ShellSidePane）。書式の帯・保存・公開は持たない。
 * - タブへ戻ったとき・見えている間の間隔ごと（src/lib/page-watch.ts。外からの書き込み）と、refresh が増えたとき
 *   （AI がこのページを書き換えた）に読み直す。
 *   読み直しの間も今の本文は出したままで、版（revision）が同じなら描き直さない（スクロールの位置を保つ）。
 * - 読めない（404・403）は「開けません」、通信の失敗は「もう一度」。読み直しの失敗では、出している本文を消さない。
 * 呼ぶ側は id ごとに key を替えて作り直す（別のページの本文を一瞬でも出さない）。
 */
export function SidePage({ id, refresh = 0, onSwap, onClose }: { id: string; refresh?: number; onSwap: () => void; onClose: () => void }) {
  const [state, setState] = useState<SideState>({ status: "loading" });
  const [tick, setTick] = useState(0);
  const aiGray = useAiGray();
  // 出している本文の revision（まだ出していなければ null）
  const shownRef = useRef<number | null>(null);

  const show = useCallback((page: ConflictPage) => {
    // 読み直しが重なって古い応答があとから届いても、出している版より前へは戻さない
    if (page.revision < (shownRef.current ?? 0)) return;
    shownRef.current = page.revision;
    setState((current) => (current.status === "ready" && current.page.revision === page.revision && current.page.title === page.title ? current : { status: "ready", page }));
  }, []);
  const fail = useCallback((error: unknown) => {
    const missing = error instanceof PageRequestError && (error.status === 404 || error.status === 403);
    if (missing) shownRef.current = null;
    setState((current) => (missing ? { status: "missing" } : current.status === "ready" ? current : { status: "error" }));
  }, []);

  useEffect(() => {
    let alive = true;
    readPageRequest(id).then(
      (page) => {
        if (alive) show(page);
      },
      (error: unknown) => {
        if (alive) fail(error);
      },
    );
    return () => {
      alive = false;
    };
  }, [id, refresh, tick, show, fail]);

  usePageWatch(async () => {
    const shown = shownRef.current;
    try {
      const check = shown === null ? { page: await readPageRequest(id) } : await checkPageRequest(id, shown);
      if ("page" in check) {
        show(check.page);
        return "changed";
      }
      // 本文は同じ。同じページの別のタブで変えた題名だけが違うことがある（本文は描き直さない）
      if (shownRef.current === shown) setState((current) => (current.status === "ready" && current.page.title !== check.title ? { ...current, page: { ...current.page, title: check.title } } : current));
      return "same";
    } catch (error) {
      fail(error);
      return watchFailure(error);
    }
  });

  return (
    <ShellSidePane pageId={id} title={state.status === "ready" ? state.page.title : undefined} onSwap={onSwap} onClose={onClose}>
      {state.status === "loading" && (
        <div className="es-side-note">
          <p role="status">{SIDE_PAGE_TEXT.loading}</p>
        </div>
      )}
      {state.status === "missing" && (
        <div className="es-side-note">
          <p role="alert">{SIDE_PAGE_TEXT.missing}</p>
        </div>
      )}
      {state.status === "error" && (
        <div className="es-side-note">
          <p role="alert">{SIDE_PAGE_TEXT.error}</p>
          <button
            type="button"
            className="es-btn es-btn--outline es-btn--sm"
            onClick={() => {
              setState({ status: "loading" });
              setTick((count) => count + 1);
            }}
          >
            {SIDE_PAGE_TEXT.retry}
          </button>
        </div>
      )}
      {state.status === "ready" && (
        // be--flush: 題名と本文の左端を揃える。be--ai-plain: AI の文を灰色にしない（「…」の切り替え。メインと同じ）。es-body: 本文の文字の大きさ（メインと同じ）
        <ReadOnlyBody blocks={state.page.blocks} label="右のページの本文" className={aiGray ? "be be--flush es-body" : "be be--flush be--ai-plain es-body"} />
      )}
    </ShellSidePane>
  );
}
