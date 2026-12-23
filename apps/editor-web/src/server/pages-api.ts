import { InvalidPageCursorError, type EditorStore } from "@niho/editor-store";
import type { AuthProvider } from "../auth/types";
import {
  conflictResponse,
  errorResponse,
  folderResponse,
  guarded,
  isSameOriginRequest,
  jsonResponse,
  noContentResponse,
  notFoundResponse,
  PAGE_BODY_MAX_BYTES,
  readJsonBody,
} from "./http";
import { parseCreatePage, parseCreateTab, parseListQuery, parseMoveParent, parsePageSave, parseTabOrder, parseTabPatch } from "./page-input";

/** API の route が使う store の操作。 */
export type PagesStore = Pick<
  EditorStore,
  | "createPage"
  | "listPageChunk"
  | "getPage"
  | "getPageHead"
  | "savePage"
  | "movePage"
  | "deletePage"
  | "discardEmptyPage"
  | "listVersions"
  | "getVersion"
  | "restoreVersion"
  | "listTrash"
  | "restoreFromTrash"
  | "createTab"
  | "resolvePage"
  | "reorderTabs"
  | "moveTab"
  | "renameTab"
  | "touchLastTab"
>;

/** store がフォルダ・入れ物の規則で断ったときの TypeError の文言（store.ts の createPage・savePage・createTab）。 */
const FOLDER_RULES =
  /^editor-store: (folder has no body|a folder cannot be inside a folder|kind cannot change to or from folder|a tab holder is made with its first tab|only a page with a body has a role|a folder has no tabs|a step page has no tabs)$/;

/** `/api/pages`・`/api/trash` が使うもの。route から渡す（テストでは差し替える）。 */
export type PagesApiDeps = {
  auth: () => AuthProvider;
  store: () => PagesStore | null;
  env?: Readonly<Record<string, string | undefined>>;
};

/** route の要求の session（無ければ null）。versions-api・trash-api も使う。 */
export async function sessionOf(request: Request, deps: PagesApiDeps) {
  return deps.auth().getSession(request);
}

/**
 * GET /api/pages?limit=&cursor= — 自分のページの一覧（更新順）を limit 件（既定 100）ずつ。
 * 応答は `{ pages, next }`。続きは next を cursor に渡して読む（無ければ null）。limit・cursor が読めなければ 400。
 */
export function listPages(request: Request, deps: PagesApiDeps): Promise<Response> {
  return guarded("GET /api/pages", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    const query = parseListQuery(new URL(request.url).searchParams);
    if (!query.ok) return errorResponse("bad_request");
    try {
      return jsonResponse(200, await store.listPageChunk(session.userId, query.value));
    } catch (error) {
      if (error instanceof InvalidPageCursorError) return errorResponse("bad_request");
      throw error;
    }
  });
}

/**
 * POST /api/pages — 新しいページ（`{}` で空のページ）。`{ kind?: 'note' | 'rec' | 'folder', parent?: id }`。
 * `parent` は本人の生きているフォルダだけ（別の人・ゴミ箱・無い id・フォルダでないは同じ 404）。
 * フォルダに本文・`parent` を付けると 400。
 */
export function createPage(request: Request, deps: PagesApiDeps): Promise<Response> {
  return guarded("POST /api/pages", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    const body = await readJsonBody(request, PAGE_BODY_MAX_BYTES);
    if (!body.ok) return body.response;
    const input = parseCreatePage(body.value);
    if (!input.ok) return errorResponse("bad_request");
    try {
      const page = await store.createPage(session.userId, input.value);
      if (!page) return notFoundResponse();
      return jsonResponse(201, { page });
    } catch (error) {
      if (error instanceof RangeError && error.message === "editor-store: page is too large") return errorResponse("page_full");
      // フォルダの規則（本文を持たない・入れ子にしない）。入口で断っているので、ここへは来ない見込み
      if (error instanceof TypeError && FOLDER_RULES.test(error.message)) return errorResponse("bad_request");
      throw error;
    }
  });
}

/**
 * GET /api/pages/{id} — 自分のページ。それ以外は全て同じ 404。
 * `?since=<revision>`（開いている画面が、外で書き換わったかを確かめる）は、revision が同じなら本文を読まずに
 * `{ same: { revision, title } }`、違えばいつもの `{ page }`。題名は revision を進めずに変わることがある（別のタブで変えた）。
 */
export function getPage(request: Request, id: string, deps: PagesApiDeps): Promise<Response> {
  return guarded("GET /api/pages/[id]", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    const since = new URL(request.url).searchParams.get("since");
    if (since !== null) {
      if (!/^\d{1,15}$/.test(since)) return errorResponse("bad_request");
      const same = await store.getPageHead(session.userId, id);
      if (!same) return notFoundResponse();
      if (same.revision === Number(since)) return jsonResponse(200, { same });
    }
    const page = await store.getPage(session.userId, id);
    return page ? jsonResponse(200, { page }) : notFoundResponse();
  });
}

/**
 * PATCH /api/pages/{id} — 題名・本文・言語などの部分更新。`baseRevision`（必須）が今の revision と違えば
 * 何も書かずに 409 と今のページ。自分のページでなければ（revision によらず）同じ 404。
 */
export function patchPage(request: Request, id: string, deps: PagesApiDeps): Promise<Response> {
  return guarded("PATCH /api/pages/[id]", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    // 本文の検査は id の有無より先（どの id でも同じ順に判定し、存在を漏らさない）
    const body = await readJsonBody(request, PAGE_BODY_MAX_BYTES);
    if (!body.ok) return body.response;
    const input = parsePageSave(body.value);
    if (!input.ok) return errorResponse("bad_request");
    const { patch, baseRevision, overwrite } = input.value;
    // 404 の判定（自分のページか）は store が revision の比較より先に行う
    let result: Awaited<ReturnType<PagesStore["savePage"]>>;
    try {
      result = await store.savePage(session.userId, id, patch, { baseRevision, overwrite });
    } catch (error) {
      // フォルダは本文を持たず、ほかの種類と行き来しない（自分のフォルダにだけ届く。ほかは store が先に null）
      if (error instanceof TypeError && FOLDER_RULES.test(error.message)) return folderResponse();
      throw error;
    }
    if (!result) return notFoundResponse();
    if (result.status === "page_full") return errorResponse("page_full");
    return result.status === "saved" ? jsonResponse(200, { page: result.page }) : conflictResponse(result.page);
  });
}

/**
 * PATCH /api/pages/{id}/parent — フォルダへ入れる・出す（`{ parent: id | null }`。`null` で上の段へ出す）。
 * 変わるのは親だけで、本文・`revision`・`updated_at` は動かない（移動は編集ではない）。
 * 段が深くなりすぎる移動は 409 `too_deep`、自分自身・自分の子孫の下へ入れる移動は 409 `cycle`、入れ先がフォルダでない・
 * フォルダをフォルダへ入れる移動は 409 `not_folder`（どれも何も書かない）。
 * 自分のページでない・入れ先が自分のページでないときは、どれも同じ 404。
 */
export function movePage(request: Request, id: string, deps: PagesApiDeps): Promise<Response> {
  return guarded("PATCH /api/pages/[id]/parent", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    // 本文の検査は id の有無より先（どの id でも同じ順に判定し、存在を漏らさない）
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const parent = parseMoveParent(body.value);
    if (!parent.ok) return errorResponse("bad_request");
    const result = await store.movePage(session.userId, id, parent.value);
    if (!result) return notFoundResponse();
    if (result === "moved") return jsonResponse(200, { parent: parent.value });
    return errorResponse(result);
  });
}

/**
 * GET /api/pages/{id}/tabs — 入れ物とタブ（#307）。id はタブでも入れ物でもよい。`{ page, tab, tabs }`:
 * `page` は入れ物（入れ物の無い 1 枚だけのページなら null）、`tab` は開くタブ（タブの id ならそれ、入れ物なら最後に開いたタブ）、
 * `tabs` は並びの順のタブ（本文は含めない）。自分のページでなければ同じ 404。
 */
export function getTabs(request: Request, id: string, deps: PagesApiDeps): Promise<Response> {
  return guarded("GET /api/pages/[id]/tabs", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    const resolved = await store.resolvePage(session.userId, id);
    return resolved ? jsonResponse(200, resolved) : notFoundResponse();
  });
}

/**
 * POST /api/pages/{id}/tabs — 入れ物にまっさらなタブを足す（帯の右端の ＋。`{ title? }`）。id はタブでも入れ物でもよい。
 * 201 `{ page }`（新しいタブ。`/p/<page.id>` で開く）。フォルダ・手順のサブページには足せない（400）。自分のページでなければ同じ 404。
 */
export function createTab(request: Request, id: string, deps: PagesApiDeps): Promise<Response> {
  return guarded("POST /api/pages/[id]/tabs", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const input = parseCreateTab(body.value);
    if (!input.ok) return errorResponse("bad_request");
    try {
      const page = await store.createTab(session.userId, id, input.value);
      if (!page) return notFoundResponse();
      return jsonResponse(201, { page });
    } catch (error) {
      if (error instanceof TypeError && FOLDER_RULES.test(error.message)) return errorResponse("bad_request");
      throw error;
    }
  });
}

/**
 * PATCH /api/pages/{id}/tabs — タブの並びを決める（`{ ids: [...] }`。入れ物の生きているタブ全部を望む順に）。
 * 足りない・余計な id が混ざれば 409 `order`（何も書かない）。200 `{ ids }`。自分のページでなければ同じ 404。
 */
export function reorderTabs(request: Request, id: string, deps: PagesApiDeps): Promise<Response> {
  return guarded("PATCH /api/pages/[id]/tabs", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const ids = parseTabOrder(body.value);
    if (!ids.ok) return errorResponse("bad_request");
    try {
      const result = await store.reorderTabs(session.userId, id, ids.value);
      if (result === null) return notFoundResponse();
      return result ? jsonResponse(200, { ids: ids.value }) : errorResponse("order");
    } catch (error) {
      if (error instanceof TypeError && FOLDER_RULES.test(error.message)) return errorResponse("bad_request");
      throw error;
    }
  });
}

/**
 * PATCH /api/pages/{id}/tab — タブの名前を変える（`{ name }`。null で外す。#308）・別の入れ物へ移す（`{ page: id }`。入れ先はタブの id でもよい）。
 * 対象がタブでない・入れ先が入れ物でないときは 409 `not_page`。200 `{ page, name }`。どちらかが自分のページでなければ同じ 404。
 */
export function patchTab(request: Request, id: string, deps: PagesApiDeps): Promise<Response> {
  return guarded("PATCH /api/pages/[id]/tab", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const patch = parseTabPatch(body.value);
    if (!patch.ok) return errorResponse("bad_request");
    try {
      // 名前（#308）。タブでない行には付かない（409 not_page）
      if (patch.value.name !== undefined) {
        const renamed = await store.renameTab(session.userId, id, patch.value.name);
        if (renamed === null) return notFoundResponse();
        if (!renamed) return errorResponse("not_page");
      }
      if (patch.value.page !== undefined) {
        const result = await store.moveTab(session.userId, id, patch.value.page);
        if (result === null) return notFoundResponse();
        if (result !== "moved") return errorResponse(result);
      }
      return jsonResponse(200, { page: patch.value.page ?? null, name: patch.value.name ?? null });
    } catch (error) {
      if (error instanceof TypeError && FOLDER_RULES.test(error.message)) return errorResponse("bad_request");
      throw error;
    }
  });
}

/**
 * POST /api/pages/{id}/discard — 何も足していないページを捨てる（「新しいページ」で作って、そのまま離れたとき）。
 * 空かどうかはサーバーが行を押さえて確かめ、空ならゴミ箱に入れずに完全に消す。空でなければ何もしない。どちらも 200
 * `{ discarded }`。本文は読まない（`pagehide` の `fetch(..., { keepalive: true })` から本文なしで呼べる）。
 * 自分のページでなければ同じ 404。
 */
export function discardPage(request: Request, id: string, deps: PagesApiDeps): Promise<Response> {
  return guarded("POST /api/pages/[id]/discard", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    const result = await store.discardEmptyPage(session.userId, id);
    return result ? jsonResponse(200, { discarded: result.discarded }) : notFoundResponse();
  });
}

/**
 * DELETE /api/pages/{id} — ゴミ箱へ入れる（30 日後に完全に消える）。子孫のページも一緒に入る。
 * 公開中のページ（子孫を含む）は 409 `published`（先に公開をやめる）。
 */
export function deletePage(request: Request, id: string, deps: PagesApiDeps): Promise<Response> {
  return guarded("DELETE /api/pages/[id]", async () => {
    const session = await sessionOf(request, deps);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    if (!store) return errorResponse("unavailable");
    const result = await store.deletePage(session.userId, id);
    if (!result) return notFoundResponse();
    return result === "deleted" ? noContentResponse() : errorResponse("published");
  });
}
