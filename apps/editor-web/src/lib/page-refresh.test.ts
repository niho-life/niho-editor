import type { Editor } from "@tiptap/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPageRefresh, type PageRefreshDeps } from "./page-refresh";
import { PageRequestError, type ConflictPage, type PageCheck } from "./pages-client";

const refreshBlocks = vi.hoisted(() => vi.fn(() => true));
vi.mock("niho-docs-ui/page/refresh-blocks", () => ({ refreshBlocks }));

const page = (revision: number, extra: Partial<ConflictPage> = {}): ConflictPage => ({ title: "外の題名", blocks: [{ type: "paragraph" }], revision, updatedAt: "2026-12-24T00:00:00.000Z", ...extra });

function setup(initial: Partial<{ revision: number; pageId: string | null; pending: boolean; usable: boolean; composing: boolean; blocked: boolean }> = {}) {
  const now = { revision: 3, pageId: "p1" as string | null, pending: false, usable: true, composing: false, blocked: false, ...initial };
  const content = { title: "前", blocks: [], lang: "ja", cover: null, lead: "前のリード" };
  const rebase = vi.fn((revision: number, next: typeof content) => {
    now.revision = revision;
    saver.content = next;
  });
  const saver = { get pageId() { return now.pageId; }, get revision() { return now.revision; }, content, rebase };
  const show = vi.fn();
  const showTitle = vi.fn();
  const deps: PageRefreshDeps = {
    editor: () => ({ isDestroyed: false }) as unknown as Editor,
    saver: () => saver as never,
    autosave: () => ({ hasPending: () => now.pending }) as never,
    usable: () => now.usable,
    isComposing: () => now.composing,
    blocked: () => now.blocked,
    show,
    showTitle,
  };
  const read = vi.fn<(id: string, revision: number) => Promise<PageCheck>>();
  return { now, rebase, show, showTitle, read, refresh: createPageRefresh(deps, read) };
}

describe("createPageRefresh", () => {
  beforeEach(() => refreshBlocks.mockReset().mockReturnValue(true));

  it("shows a page written elsewhere and moves the saver to its revision, keeping what the response left out", async () => {
    const { refresh, read, rebase, show } = setup();
    const next = page(5, { lead: null });
    read.mockResolvedValue({ page: next });
    expect(await refresh()).toBe("changed");
    expect(read).toHaveBeenCalledWith("p1", 3);
    expect(rebase).toHaveBeenCalledWith(5, { title: "外の題名", blocks: next.blocks, lang: "ja", cover: null, lead: null });
    expect(show).toHaveBeenCalledWith(next);
  });

  it.each([
    ["入力がまだ届いていない・競合や失敗で止まっている", { pending: true }],
    ["変換中", { composing: true }],
    ["下書きを読み終えていない・本文を読めない", { usable: false }],
    ["AI の変更を表示中", { blocked: true }],
    ["まだ作っていないページ", { pageId: null }],
  ])("asks nothing while the page cannot be replaced: %s", async (_name, state) => {
    const { refresh, read } = setup(state);
    expect(await refresh()).toBe("same");
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ["入力した", { pending: true }],
    ["変換を始めた", { composing: true }],
    ["入力の保存が先に終わった", { revision: 5 }],
  ])("leaves the screen alone when, while reading, the user: %s", async (_name, change) => {
    const { refresh, read, now, rebase, show } = setup();
    read.mockImplementation(async () => {
      Object.assign(now, change);
      return { page: page(5) };
    });
    expect(await refresh()).toBe("same");
    expect(refreshBlocks).not.toHaveBeenCalled();
    expect(rebase).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it("takes a title that changed without a new revision (another tab of the page), once, and leaves the body alone", async () => {
    const { refresh, read, rebase, show, showTitle, now } = setup();
    read.mockResolvedValue({ title: "別のタブで変えた題名" });
    expect(await refresh()).toBe("changed");
    expect(rebase).toHaveBeenCalledWith(3, expect.objectContaining({ title: "別のタブで変えた題名", lead: "前のリード" }));
    expect(showTitle).toHaveBeenCalledWith("別のタブで変えた題名");
    expect(refreshBlocks).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(await refresh()).toBe("same");
    expect(showTitle).toHaveBeenCalledTimes(1);
    // 読んでいる間に自分の題名の保存が終わったら、前の題名では戻さない
    read.mockImplementationOnce(async () => {
      now.revision = 4;
      return { title: "古い題名" };
    });
    expect(await refresh()).toBe("same");
    expect(showTitle).toHaveBeenCalledTimes(1);
  });

  it("does not read a body it cannot show again and again, but takes the next revision", async () => {
    const { refresh, read, rebase, showTitle } = setup();
    refreshBlocks.mockReturnValueOnce(false);
    read.mockResolvedValueOnce({ page: page(4) }).mockResolvedValueOnce({ title: "載せられない版の題名" }).mockResolvedValueOnce({ page: page(5) });
    expect(await refresh()).toBe("same");
    expect(rebase).not.toHaveBeenCalled();
    expect(await refresh()).toBe("same");
    expect(read).toHaveBeenLastCalledWith("p1", 4);
    expect(showTitle).not.toHaveBeenCalled();
    expect(await refresh()).toBe("changed");
    expect(rebase).toHaveBeenCalledWith(5, expect.anything());
  });

  it("tells a page that is gone from a failure worth another try (a lapsed sign-in is renewed in the background)", async () => {
    const { refresh, read } = setup();
    for (const [error, result] of [[new PageRequestError(404), "gone"], [new PageRequestError(403), "gone"], [new PageRequestError(401), "failed"], [new PageRequestError(503), "failed"], [new TypeError("offline"), "failed"]] as const) {
      read.mockRejectedValueOnce(error);
      expect(await refresh()).toBe(result);
    }
  });
});
