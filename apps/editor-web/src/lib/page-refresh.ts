import type { Editor } from "@tiptap/core";
import { refreshBlocks } from "niho-docs-ui/page/refresh-blocks";
import type { AiBridgeDeps } from "./ai-bridge";
import { contentOf, type PageSaver } from "./page-save";
import { watchFailure, type WatchResult } from "./page-watch";
import { checkPageRequest, type ConflictPage, type PageCheck } from "./pages-client";

/** ページの側の部品（どれも呼んだ時点の値を返す）。 */
export type PageRefreshDeps = Pick<AiBridgeDeps, "editor" | "saver" | "autosave" | "usable" | "isComposing" | "showTitle"> & {
  /** 本文を差し替えられない表示の最中（AI の「変更を見る」）。 */
  blocked: () => boolean;
  /** 本文と保存の部品を新しくしたあと、題名・言語・カバー・リードを画面に出す。 */
  show: (page: ConflictPage) => void;
};

/**
 * 外（CLI の AI・別の端末）から書かれたページを、開いている画面に載せる。
 *
 * - 載せるのは、画面の中身が全てサーバーに届いているときだけ。未保存の入力がある・保存の途中・競合や失敗で止まっている・
 *   変換中なら何もしない（次に確かめる。書いている途中なら、今までどおり保存が 409 になって競合の帯で選べる）。
 * - 読んでいる間に入力や保存があったら載せない。載せる直前にもう一度、同じ条件と revision を確かめる。
 * - revision が同じで題名だけが違うとき（同じページの別のタブで変えた）は、題名だけを新しくする。
 * - 今の schema で読めない本文は載せず、その revision を覚えて何度も読まない。
 */
export function createPageRefresh(deps: PageRefreshDeps, read: typeof checkPageRequest = checkPageRequest): () => Promise<WatchResult> {
  let unusable = 0;
  const settled = (): { editor: Editor; saver: PageSaver; pageId: string } | null => {
    const editor = deps.editor();
    const saver = deps.saver();
    const autosave = deps.autosave();
    if (!editor || editor.isDestroyed || !saver || saver.pageId === null || !autosave) return null;
    if (autosave.hasPending() || !deps.usable() || deps.isComposing() || deps.blocked()) return null;
    return { editor, saver, pageId: saver.pageId };
  };
  return async () => {
    const before = settled();
    if (!before) return "same";
    const since = Math.max(before.saver.revision, unusable);
    let check: PageCheck;
    try {
      check = await read(before.pageId, since);
    } catch (error) {
      return watchFailure(error);
    }
    const now = settled();
    if (!now || now.saver !== before.saver) return "same";
    if ("title" in check) {
      const { saver } = now;
      if (saver.revision !== since || saver.content.title === check.title) return "same";
      saver.rebase(since, { ...saver.content, title: check.title });
      deps.showTitle(check.title);
      return "changed";
    }
    const { page } = check;
    if (page.revision <= now.saver.revision) return "same";
    if (!refreshBlocks(now.editor, page.blocks)) {
      unusable = page.revision;
      return "same";
    }
    now.saver.rebase(page.revision, { ...now.saver.content, ...contentOf(page) });
    deps.show(page);
    return "changed";
  };
}
