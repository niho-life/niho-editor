import { createHash } from "node:crypto";
import {
  CLI_CHALLENGE_PATTERN,
  CLI_KEY_PATTERN,
  SEARCH_LIMIT_MAX,
  SEARCH_QUERY_MAX_CHARS,
  approveCliLogin,
  authenticateCliKey,
  claimCliLogin,
  cleanCliLabel,
  continuesCliWrite,
  getChatReadablePage,
  isPositiveInteger,
  isStorableText,
  listChatFolders,
  listChatPages,
  listCliConnections,
  normalizeSearchQuery,
  readTranscriptText,
  recordCliWrite,
  revokeCliConnection,
  searchPages,
  type ChatChangeInput,
  type ChatReadablePage,
  type CliIdentity,
  type Database,
  type EditorStore,
  type Page,
  type PageVersionSummary,
} from "@niho/editor-store";
import { markdownToBlocks } from "niho-docs-ui/page/markdown";
import { PAGE_SEARCH_LIMIT_DEFAULT, PAGE_SEARCH_LIMIT_MAX } from "../ai/chat";
import { pageParagraphs, parseRemoveImages } from "../ai/page-parts";
import type { AuthProvider } from "../auth/types";
import type { RateLimiter } from "../public-api/rate-limit";
import { createToolRunner, readTranscript, withAiMarks, type ChatPagesStore, type TranscriptRead } from "./chat-api";
import { errorResponse, expectedOrigin, guarded, isSameOriginRequest, jsonResponse, noContentResponse, notFoundResponse, readJsonBody } from "./http";
import { MAX_TITLE_CHARS, parseBlocks } from "./page-input";

/**
 * 外の AI（Codex・Claude Code）が使う CLI の API（#361。設計は docs/architecture/editor-cli.md）。
 *
 * - 鍵の口（`connection`・`tools`）は `Authorization: Bearer` だけを見て、cookie も session も読まない（だから Origin を見ない）。
 *   session の口（`login/approve`・`connections`）は、更新系で同じ origin だけを受ける。
 * - `edit`・`write` は画面の AI チャットと同じ実装（`createToolRunner`）を通す。要求ごとに、対象の 1 ページだけを書ける作業場を渡す。
 * - 鍵・verifier・題名・本文・検索語は、ログにもエラーにも入れない。
 */

/** 1 つの鍵で 1 分に受ける要求の数（instance ごと）。 */
export const CLI_RATE_LIMIT = { limit: 120, windowMs: 60_000 } as const;
/** 道具の要求の本文の上限。 */
export const CLI_TOOL_BODY_MAX_BYTES = 2 * 1024 * 1024;
const LOGIN_BODY_MAX_BYTES = 4 * 1024;

type CliDb = { store: EditorStore; pool: Database };

export type CliApiDeps = {
  auth: () => AuthProvider;
  /** DB が使えないときは null（503）。 */
  db: () => CliDb | null;
  /** instance の中で 1 つ（要求をまたいで数える）。 */
  limiter: () => RateLimiter;
  env?: Readonly<Record<string, string | undefined>>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

// ---------------------------------------------------------------------------
// ログインと接続

/** POST /api/cli/login/approve — 本人が画面で「許可する」を押した。未認証 401、別の origin 403、接続が上限・別の人が許可済みは 409。 */
export function approveCliLoginRoute(request: Request, deps: CliApiDeps): Promise<Response> {
  return guarded("POST /api/cli/login/approve", async () => {
    const session = await deps.auth().getSession(request);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const db = deps.db();
    if (!db) return errorResponse("unavailable");
    const body = await readJsonBody(request, LOGIN_BODY_MAX_BYTES);
    if (!body.ok) return body.response;
    const input = body.value;
    if (!isPlainObject(input) || !hasOnlyKeys(input, ["challenge"]) || typeof input.challenge !== "string" || !CLI_CHALLENGE_PATTERN.test(input.challenge)) {
      return errorResponse("bad_request");
    }
    const result = await approveCliLogin(db.pool, session.userId, session.mode, input.challenge);
    if (result === "limit") return jsonResponse(409, { error: "connection_limit" });
    if (result === "taken") return jsonResponse(409, { error: "already_approved" });
    return noContentResponse();
  });
}

/** POST /api/cli/login/claim — CLI が verifier を示して鍵を受け取る（1 回だけ）。まだ許可されていなければ 202。 */
export function claimCliLoginRoute(request: Request, deps: CliApiDeps): Promise<Response> {
  return guarded("POST /api/cli/login/claim", async () => {
    const db = deps.db();
    if (!db) return errorResponse("unavailable");
    const body = await readJsonBody(request, LOGIN_BODY_MAX_BYTES);
    if (!body.ok) return body.response;
    const input = body.value;
    if (!isPlainObject(input) || !hasOnlyKeys(input, ["verifier", "label"])) return errorResponse("bad_request");
    const label = cleanCliLabel(input.label);
    if (label === null || typeof input.verifier !== "string" || !CLI_CHALLENGE_PATTERN.test(input.verifier)) return errorResponse("bad_request");
    const result = await claimCliLogin(db.pool, input.verifier, label);
    if (result.status === "pending") return jsonResponse(202, { status: "pending" });
    if (result.status === "limit") return jsonResponse(409, { error: "connection_limit" });
    return jsonResponse(200, { token: result.token, expiresAt: result.expiresAt });
  });
}

type Keyed = { ok: true; identity: CliIdentity; db: CliDb } | { ok: false; response: Response };

/** `Authorization: Bearer` の鍵だけで本人を決める（cookie・session は見ない）。 */
async function keyOf(request: Request, deps: CliApiDeps): Promise<Keyed> {
  const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (token === undefined || !CLI_KEY_PATTERN.test(token)) return { ok: false, response: errorResponse("unauthorized") };
  const allowed = deps.limiter().take(createHash("sha256").update(token).digest("hex"), Date.now());
  if (!allowed.ok) {
    const response = jsonResponse(429, { error: "rate_limited" });
    response.headers.set("Retry-After", String(allowed.retryAfterSeconds));
    return { ok: false, response };
  }
  const db = deps.db();
  if (!db) return { ok: false, response: errorResponse("unavailable") };
  const identity = await authenticateCliKey(db.pool, token, deps.auth().mode);
  return identity ? { ok: true, identity, db } : { ok: false, response: errorResponse("unauthorized") };
}

/** GET /api/cli/connection — この鍵の接続。 */
export function readCliConnectionRoute(request: Request, deps: CliApiDeps): Promise<Response> {
  return guarded("GET /api/cli/connection", async () => {
    const keyed = await keyOf(request, deps);
    if (!keyed.ok) return keyed.response;
    return jsonResponse(200, { label: keyed.identity.label, expiresAt: keyed.identity.expiresAt });
  });
}

/** DELETE /api/cli/connection — この鍵の接続を切る（`logout`）。 */
export function deleteCliConnectionRoute(request: Request, deps: CliApiDeps): Promise<Response> {
  return guarded("DELETE /api/cli/connection", async () => {
    const keyed = await keyOf(request, deps);
    if (!keyed.ok) return keyed.response;
    await revokeCliConnection(keyed.db.pool, keyed.identity.owner, keyed.identity.id);
    return noContentResponse();
  });
}

/** GET /api/cli/connections — 本人の有効な接続の一覧（設定の画面）。 */
export function listCliConnectionsRoute(request: Request, deps: CliApiDeps): Promise<Response> {
  return guarded("GET /api/cli/connections", async () => {
    const session = await deps.auth().getSession(request);
    if (!session) return errorResponse("unauthorized");
    const db = deps.db();
    if (!db) return errorResponse("unavailable");
    return jsonResponse(200, { connections: await listCliConnections(db.pool, session.userId) });
  });
}

/** DELETE /api/cli/connections/{id} — 本人の接続を切る。本人のものでない・無い・不正な id は同じ 404。 */
export function disconnectCliConnectionRoute(request: Request, id: string, deps: CliApiDeps): Promise<Response> {
  return guarded("DELETE /api/cli/connections/[id]", async () => {
    const session = await deps.auth().getSession(request);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const db = deps.db();
    if (!db) return errorResponse("unavailable");
    return (await revokeCliConnection(db.pool, session.userId, id)) ? noContentResponse() : notFoundResponse();
  });
}

// ---------------------------------------------------------------------------
// 道具

/**
 * - `bad_input`: 入力の形が違う（ページを見る前に分かるもの）。
 * - `refused`: 形は合っているが、そのページには書けない・読めない（画像が消える・find が見つからない・文字起こしのタブなど）。
 */
export type CliToolCode = "not_found" | "conflict" | "refused" | "bad_input" | "page_full";
export type CliToolReply = { ok: true; result: unknown } | { ok: false; code: CliToolCode; message: string };

type ToolContext = CliDb & { identity: CliIdentity; origin: string };
type ToolInput = Record<string, unknown>;

const done = (result: unknown): CliToolReply => ({ ok: true, result });
const fail = (code: CliToolCode, message: string): CliToolReply => ({ ok: false, code, message });
const badInput = (message: string): CliToolReply => fail("bad_input", message);

/** 他人の・無い・ゴミ箱の・フォルダの id のどれにも同じ応答を返す（列挙を防ぐ）。 */
const PAGE_NOT_FOUND = fail("not_found", "そのページは見つかりません。list か search で id を確かめてください。");
const FOLDER_NOT_FOUND = fail("not_found", "そのフォルダは見つかりません。folders で id を確かめてください。");
const PAGE_FULL = fail("page_full", "ページ全体の 30 MiB の上限を超えるため保存できませんでした。本文や画像を減らしてください。");
const NEEDS_PAGE_ID = badInput("page_id にページの id を渡してください。");
const BODY_NOT_STORABLE = badInput("本文が大きすぎるか、保存できない形です。");

/** チャットの道具の言葉 → CLI の言葉（runner が返す文は、画面の AI チャットのモデルに向けて書いてある）。 */
const CLI_WORDS: readonly (readonly [string, string])[] = [
  ["read_page", "read"],
  ["edit_page", "edit"],
  ["write_page", "write"],
  ["create_page", "create"],
  ["list_pages", "list"],
  ["list_folders", "folders"],
  ["search_pages", "search"],
  ["base_revision", "--revision"],
  ["remove_images", "--remove-image"],
  ["この会話では", "CLI では"],
];

function cliWords(message: string): string {
  return CLI_WORDS.reduce((text, [from, to]) => text.replaceAll(from, to), message);
}

const urlOf = (context: ToolContext, pageId: string): string => `${context.origin}/p/${pageId}`;

/** ページを開く。入れ物の id なら最後に開いたタブに解決してから、本人の読めるページかを確かめる。 */
async function openPage({ store, pool, identity }: ToolContext, id: string): Promise<{ page: Page; readable: ChatReadablePage } | null> {
  const page = (await store.resolvePage(identity.owner, id))?.tab;
  const readable = page ? await getChatReadablePage(pool, identity.owner, page.id) : null;
  return page && readable ? { page, readable } : null;
}

/** 題名（前後の空白を除いて 1〜500 字。改行は空白にする）。合わなければ null。 */
function cleanTitle(value: unknown): string | null {
  if (typeof value !== "string" || !isStorableText(value)) return null;
  const title = value.replace(/[\r\n\t]+/gu, " ").trim();
  return title !== "" && Array.from(title).length <= MAX_TITLE_CHARS ? title : null;
}

const BAD_TITLE = badInput(`title に題名（1〜${MAX_TITLE_CHARS} 字）を渡してください。`);

const isBody = (value: unknown): value is string => typeof value === "string" && isStorableText(value);

async function folders({ pool, identity }: ToolContext): Promise<CliToolReply> {
  return done({ folders: await listChatFolders(pool, identity.owner) });
}

async function pages(context: ToolContext, input: ToolInput): Promise<CliToolReply> {
  const { folder_id: folderId, offset = 0 } = input;
  if (folderId !== undefined && typeof folderId !== "string") return badInput("folder_id には folders の id を渡してください。");
  if (offset !== 0 && !isPositiveInteger(offset)) return badInput("offset には 0 以上の整数（返った next_offset）を渡してください。");
  const listed = await listChatPages(context.pool, context.identity.owner, folderId === undefined ? { all: true } : { folderId }, offset);
  if (!listed) return FOLDER_NOT_FOUND;
  return done({
    total: listed.total,
    next_offset: listed.nextOffset,
    pages: listed.pages.map((page) => ({
      id: page.id,
      title: page.title,
      tab: page.tab,
      kind: page.kind,
      folder: page.folder,
      updated_at: page.updatedAt,
      chars: page.chars,
      transcript: page.transcriptOf !== null,
      url: urlOf(context, page.id),
    })),
  });
}

async function search(context: ToolContext, input: ToolInput): Promise<CliToolReply> {
  const query = typeof input.query === "string" ? normalizeSearchQuery(input.query) : "";
  if (query === "" || Array.from(query).length > SEARCH_QUERY_MAX_CHARS) return badInput(`query に探す語句（1〜${SEARCH_QUERY_MAX_CHARS} 字）を渡してください。`);
  const { limit = PAGE_SEARCH_LIMIT_DEFAULT } = input;
  if (!isPositiveInteger(limit) || limit > PAGE_SEARCH_LIMIT_MAX) return badInput(`limit には 1〜${PAGE_SEARCH_LIMIT_MAX} の整数を渡してください。`);
  // フォルダは本文を持たないので除く。除いた分で足りなくならないよう、検索の上限まで引いてから切る（チャットの search_pages と同じ）
  const hits = (await searchPages(context.pool, context.identity.owner, query, { limit: SEARCH_LIMIT_MAX })).filter((hit) => hit.kind !== "folder").slice(0, limit);
  return done({
    pages: hits.map((hit) => ({ id: hit.id, title: hit.title, tab: hit.tab, kind: hit.kind, updated_at: hit.updatedAt, snippet: hit.snippet, url: urlOf(context, hit.id) })),
  });
}

const RANGE_KEYS = ["from", "to", "transcript_from", "transcript_to"] as const;

async function read(context: ToolContext, input: ToolInput): Promise<CliToolReply> {
  if (typeof input.page_id !== "string") return NEEDS_PAGE_ID;
  for (const key of RANGE_KEYS) {
    if (input[key] !== undefined && !isPositiveInteger(input[key])) return badInput(`${key} には 1 以上の番号を渡してください。`);
  }
  const range = input as Partial<Record<(typeof RANGE_KEYS)[number], number>>;
  const opened = await openPage(context, input.page_id);
  if (!opened) return PAGE_NOT_FOUND;
  const { page, readable } = opened;
  const paragraphs = pageParagraphs(page.blocks);
  if (!paragraphs.ok) return fail("refused", cliWords(paragraphs.reason));

  const total = paragraphs.value.parts.length;
  const from = range.from ?? 1;
  const to = range.to ?? total;
  if ((range.from !== undefined || range.to !== undefined) && (from > to || to > total)) return badInput(`範囲が本文の外です。この本文は ${total} 段落です。`);

  // 録音のページと文字起こしのタブには、文字起こしも添える（読み取り専用。本文とは別の項目）
  const recording = page.kind === "rec" || readable.transcriptOf !== null ? await readTranscriptText(context.pool, context.identity.owner, page.id) : null;
  let transcript: TranscriptRead | null = null;
  if (recording && recording.segments.length > 0) {
    const segments = recording.segments.length;
    const transcriptFrom = range.transcript_from ?? 1;
    const transcriptTo = range.transcript_to ?? segments;
    if (transcriptFrom > transcriptTo || transcriptFrom > segments) return badInput(`文字起こしの範囲が外です。この文字起こしは ${segments} 区間です。`);
    transcript = readTranscript(recording, transcriptFrom, transcriptTo);
  }
  return done({
    id: page.id,
    title: page.title,
    kind: page.kind,
    revision: page.revision,
    url: urlOf(context, page.id),
    total,
    from: Math.min(from, total),
    to,
    // 段落を空行でつないだもの。edit の find は、この文字列の中を探す（pageParagraphs の joined と同じ形）
    markdown: paragraphs.value.parts.slice(from - 1, to).join("\n\n"),
    ...(transcript ? { transcript } : {}),
  });
}

async function create(context: ToolContext, input: ToolInput): Promise<CliToolReply> {
  const title = cleanTitle(input.title);
  if (title === null) return BAD_TITLE;
  if (!isBody(input.markdown)) return badInput("markdown に本文の全体を渡してください。");
  if (input.folder_id !== undefined && typeof input.folder_id !== "string") return badInput("folder_id には folders の id を渡してください。");
  const parsed = markdownToBlocks(input.markdown, { headings: "clamp" });
  if (!parsed.ok) return badInput(`本文を読めませんでした: ${parsed.reason}`);
  const blocks = parseBlocks(parsed.blocks);
  if (!blocks.ok) return BODY_NOT_STORABLE;
  const { store, identity } = context;
  let page: Page | null;
  try {
    page = await store.createPage(identity.owner, { title, blocks: withAiMarks([], blocks.value), parent: input.folder_id ?? null });
  } catch (error) {
    if (error instanceof RangeError) return PAGE_FULL;
    throw error;
  }
  if (!page) return FOLDER_NOT_FOUND;
  // 作ったときの本文にも戻れるよう、最初の edit では版を作る（作ったことを「続けて書いている」に数えない）
  await remember(context, null);
  return done({ id: page.id, title: page.title, revision: page.revision, url: urlOf(context, page.id) });
}

/** 最後の書き込みを残す。書いたあとのことなので、残せなくても応答は成功のまま（次の書き込みで版が 1 つ増えるだけ）。 */
async function remember({ pool, identity }: ToolContext, write: { pageId: string; revision: number } | null): Promise<void> {
  try {
    await recordCliWrite(pool, identity.owner, identity.id, write);
  } catch (error) {
    console.error("editor-web: cli write not recorded", { name: error instanceof Error ? error.name : "unknown" });
  }
}

/** 版をまとめたときに runner へ返す値（runner は「版を残せたか」だけを見る。番号は CLI の応答に出ない）。 */
const MERGED_VERSION: PageVersionSummary = { version: 0, reason: "ai", createdAt: "", blockCount: 0 };

const notForCli = async (): Promise<never> => {
  throw new Error("cli: the runner may only edit an existing page");
};

/**
 * `edit`・`write`。画面の AI チャットの道具をそのまま使い、書けるページを 1 枚だけ入れた作業場を渡す。
 * 版のまとめ（設計 §5）は、runner に渡す `createVersion` を包んで行う: この接続の最後の書き込みが同じページ・`base_revision` と同じ版・
 * 30 分以内なら、書く前の本文は自分が書いたものなので新しい版を作らない。`savePage` は今の版が `base_revision` のときだけ書くので、
 * 確かめてから書くまでに人の保存が入っても、まとめて消えることは無い（競合になる）。
 */
async function rewrite(context: ToolContext, name: "edit_page" | "write_page", input: ToolInput): Promise<CliToolReply> {
  const { store, pool, identity } = context;
  if (typeof input.page_id !== "string") return NEEDS_PAGE_ID;
  if (!isPositiveInteger(input.base_revision)) return badInput("--revision に、read で返った revision を渡してください。");
  if (parseRemoveImages(input.remove_images) === null) return badInput("--remove-image には、消す画像の id（niho-asset: のあとの id）を渡してください。");
  if (name === "edit_page") {
    if (!isBody(input.find) || input.find === "") return badInput("find に、本文の中の置き換える文字列を渡してください。");
    if (!isBody(input.replace)) return badInput("replace に、置き換えたあとの文字列を渡してください。");
  } else if (!isBody(input.markdown)) {
    return badInput("markdown に本文の全体を渡してください。");
  }
  const base = input.base_revision;
  const opened = await openPage(context, input.page_id);
  if (!opened) return PAGE_NOT_FOUND;
  const { readable } = opened;

  // runner は断った理由を文でだけ返すので、store の結果から分かる種類はここで覚える
  let failed: CliToolReply | null = null;
  const existing = <T>(value: T | null): T | null => {
    if (value === null) failed = PAGE_NOT_FOUND;
    return value;
  };
  const pagesStore: ChatPagesStore = {
    getPage: async (owner, id) => existing(await store.getPage(owner, id)),
    createVersion: async (owner, id, reason) =>
      (await continuesCliWrite(pool, owner, identity.id, { pageId: id, revision: base })) ? MERGED_VERSION : existing(await store.createVersion(owner, id, reason)),
    savePage: async (owner, id, patch, options) => {
      const saved = existing(await store.savePage(owner, id, patch, options));
      if (saved?.status === "page_full") failed = PAGE_FULL;
      return saved;
    },
    createPage: notForCli,
    restoreVersion: notForCli,
    deletePage: notForCli,
  };
  const changes = new Map<string, ChatChangeInput & { title: string }>();
  const run = createToolRunner({ store: pagesStore, owner: identity.owner, workspace: [{ ...readable, open: true, writable: true }], changes });
  const outcome = await run({ name, input: { ...input, page_id: readable.id } });
  if (!outcome.ok) return failed ?? fail(outcome.conflict ? "conflict" : "refused", cliWords(outcome.result));

  const change = changes.get(readable.id)!;
  await remember(context, { pageId: readable.id, revision: change.revision });
  const { paragraphs, chars, delta } = JSON.parse(outcome.result) as { paragraphs?: number[]; chars: number; delta: number };
  return done({ id: readable.id, title: change.title, revision: change.revision, url: urlOf(context, readable.id), ...(paragraphs ? { paragraphs } : {}), chars, delta });
}

async function rename(context: ToolContext, input: ToolInput): Promise<CliToolReply> {
  if (typeof input.page_id !== "string") return NEEDS_PAGE_ID;
  const title = cleanTitle(input.title);
  if (title === null) return BAD_TITLE;
  const opened = await openPage(context, input.page_id);
  if (!opened) return PAGE_NOT_FOUND;
  const { page } = opened;
  // 本文は変えないので版は作らない。revision は進むので、このあとの最初の edit は版を作る
  const saved = await context.store.savePage(context.identity.owner, page.id, { title }, { baseRevision: page.revision });
  if (!saved) return PAGE_NOT_FOUND;
  if (saved.status === "page_full") return PAGE_FULL;
  if (saved.status === "conflict") return fail("conflict", "ちょうど別の画面で保存されたので、題名を変えられませんでした。もう一度実行してください。");
  return done({ id: page.id, title: saved.page.title, previous_title: page.title, revision: saved.page.revision, url: urlOf(context, page.id) });
}

const TOOLS: Readonly<Record<string, { keys: readonly string[]; run: (context: ToolContext, input: ToolInput) => Promise<CliToolReply> }>> = {
  folders: { keys: [], run: folders },
  pages: { keys: ["folder_id", "offset"], run: pages },
  search: { keys: ["query", "limit"], run: search },
  read: { keys: ["page_id", ...RANGE_KEYS], run: read },
  create: { keys: ["title", "markdown", "folder_id"], run: create },
  edit: { keys: ["page_id", "find", "replace", "base_revision", "remove_images"], run: (context, input) => rewrite(context, "edit_page", input) },
  write: { keys: ["page_id", "markdown", "base_revision", "remove_images"], run: (context, input) => rewrite(context, "write_page", input) },
  rename: { keys: ["page_id", "title"], run: rename },
};

/** POST /api/cli/tools — `{ tool, input }`。道具の失敗（無いページ・競合・断り）は 200 の `{ ok: false, code, message }`。 */
export function runCliTool(request: Request, deps: CliApiDeps): Promise<Response> {
  return guarded("POST /api/cli/tools", async () => {
    const keyed = await keyOf(request, deps);
    if (!keyed.ok) return keyed.response;
    const origin = expectedOrigin(request, deps.env);
    if (origin === null) return errorResponse("unavailable");
    const body = await readJsonBody(request, CLI_TOOL_BODY_MAX_BYTES);
    if (!body.ok) return body.response;
    if (!isPlainObject(body.value) || !hasOnlyKeys(body.value, ["tool", "input"])) return errorResponse("bad_request");
    const { tool: name, input = {} } = body.value;
    if (typeof name !== "string" || !isPlainObject(input)) return errorResponse("bad_request");
    const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name]! : null;
    if (!tool) return jsonResponse(200, badInput("その道具はありません。CLI が古いか新しすぎるかもしれません。"));
    if (!hasOnlyKeys(input, tool.keys)) return jsonResponse(200, badInput(`使えない項目が入っています。使えるのは ${tool.keys.join("・") || "（なし）"} です。`));
    return jsonResponse(200, await tool.run({ ...keyed.db, identity: keyed.identity, origin }, input));
  });
}
