import { estimateCachedTokenCostUsd } from "@niho/docs-core";
import {
  DEFAULT_EDITOR_SETTINGS,
  MESSAGE_TEXT_MAX_CHARS,
  SEARCH_LIMIT_MAX,
  monthKeyJst,
  type AiMessage,
  type AiMessageChange,
  type AiUsageDelta,
  type AiUsageTotals,
  type AiUsageSource,
  type Block,
  type ChatChangeInput,
  type ChatFolder,
  type ChatListedPage,
  type ChatPageList,
  type ChatPageScope,
  type ChatReadablePage,
  type ChatTurnInput,
  type ChatWorkspacePage,
  type CreatePageInput,
  type ChatContextOf,
  type EditorSettings,
  type OwnerId,
  type Page,
  type PageFields,
  type PageVersionSummary,
  type SearchHit,
  type TranscriptText,
  type RestoreResult,
  type SaveResult,
} from "@niho/editor-store";
// 画面の部品に触れない Markdown の往復（docs-ui。Mac の保管庫と同じ変換を使う）
import { markdownToBlocks } from "niho-docs-ui/page/markdown";
import { blockText, diffBlocks, markAiInserted } from "../ai/block-diff";
import { PARTS_TEXT, blockToPartsMarkdown, checkParts, finishParts, pageParagraphs, pageToPartsMarkdown, parsePartsMarkdown, parseRemoveImages, partsMarkdownToBlocks } from "../ai/page-parts";
import type { AiComposeBackend } from "../ai/config";
import {
  MAX_CHAT_INPUT_CHARS,
  MAX_CHAT_READ_CHARS,
  MAX_PAGE_SEARCH_QUERY_CHARS,
  MAX_TRANSCRIPT_QUERY_CHARS,
  PAGE_SEARCH_LIMIT_DEFAULT,
  PAGE_SEARCH_LIMIT_MAX,
  WEB_SEARCH_COST_MICRO_USD,
  buildChatMessages,
  buildChatSystem,
  chatContextSections,
  isChatToolName,
  runChatTurn,
  type ChatContextSection,
  type ChatEvent,
  type ChatGuide,
  type ChatRecordingInfo,
  type ChatHistoryTurn,
  type ChatItem,
  type ChatRun,
  type ChatWebSearch,
  type ToolOutcome,
  paragraphLabel,
  webSearchTool,
} from "../ai/chat";
import { keepsOutsideEdges, outsideEdgesOf, parseChatSelection, selectionParagraphLabel, type ChatSelection, type OutsideEdges } from "../ai/chat-selection";
import { wrapUntrusted } from "../ai/prompt";
import type { AiUsageReport } from "../ai/model";
import type { AuthProvider } from "../auth/types";
import { PAGE_BODY_MAX_BYTES, conflictResponse, errorResponse, isSameOriginRequest, jsonResponse, notFoundResponse, readJsonBody } from "./http";
import { parseBlocks } from "./page-input";

/**
 * AI チャット（#38）。旧アプリ（NIHO docs）の「修正の会話」と同じ動き: **AI が道具でページを直接書き換える**。
 * 依頼の中でページが変わる。安全のための約束:
 *
 * - 書けるのは「開いているページのフォルダの中」だけ（タブ・録音・その段階。フォルダの外のページならそのページだけ。#312。`listChatWorkspace`）
 *   と、その依頼で作ったページ。作業場の外へ書く道具は、版も残さずに断る（prepareWrite）。
 * - 読むだけなら本人の全ページ（ゴミ箱・フォルダ・入れ物を除く）を、AI が道具（list_folders・list_pages の folder_id・all・
 *   search_pages）で探して read_page で読める（#356）。作業場の外の本文と検索の結果は信頼しないデータとして包む。
 *   1 回の依頼で読める字数は MAX_CHAT_READ_CHARS まで。Mac CLI には道具を渡さず、別ページを頼まれたときだけ画面が同じ上限の読み取り専用スナップショットを作る（#357）。
 * - 会話は利用者のもので、どのページからでも続けられる（#312。画面はページを開いたときにそのページで最後に話した会話を選ぶ。#344）。
 *   指示の文脈（この録音について・文書ガイド）は turn ごとに今のページから組み直す。
 * - 書く前に必ず今の本文を版（`ai`）に残し、その版の番号を会話に書く → 人が「元に戻す」で戻せる。
 * - 書き込み（edit_page・write_page）は AI が読んだ版（`base_revision`）が今の版と同じときだけ（#278）。
 *   Mac CLI の書き戻し（recordDeviceChatTurn）は、CLI が読んだ版（`deviceRevisions`）をその前提に使う。
 * - 月の上限は往復のたびに見て、上限以上ならモデルを呼ばずに止める。
 * - 鍵・プロンプト・本文はログ・エラーに出さない。会話に残すのは作業の要約（道具・ページの名前・成否）だけ。
 */

export type ChatPagesStore = {
  getPage: (owner: OwnerId, id: string) => Promise<Page | null>;
  savePage: (owner: OwnerId, id: string, patch: { blocks: Block[] }, options: { baseRevision: number }) => Promise<SaveResult | null>;
  createVersion: (owner: OwnerId, id: string, reason: "ai") => Promise<PageVersionSummary | null>;
  /** 上の段に作る（チャットからはフォルダの中に作らない）。 */
  createPage: (owner: OwnerId, input: Omit<CreatePageInput, "parent">) => Promise<Page>;
  restoreVersion: (
    owner: OwnerId,
    id: string,
    version: number,
    options: { baseRevision: number; accept: (blocks: unknown) => Block[] | null },
  ) => Promise<RestoreResult | null>;
  deletePage: (owner: OwnerId, id: string) => Promise<"deleted" | "published" | null>;
};

export type ChatConversationStore = {
  workspace: (owner: OwnerId, pageId: string) => Promise<ChatWorkspacePage[] | null>;
  /** 開いているページの文脈の手がかり（元の録音・フォルダの手順。#312）。渡さなければ録音ページとその段階だけが録音の文脈を持つ。 */
  context?: (owner: OwnerId, pageId: string) => Promise<ChatContextOf | null>;
  /** 文字起こしの本文（read_page・search_transcript。文字起こしのタブならその本文、録音のタブなら最新のタブ。#310）。渡さなければ探せない。他人の・無いページは null。 */
  recording?: (owner: OwnerId, pageId: string) => Promise<TranscriptText | null>;
  /** 録音ページの「この録音について」（背景・登場人物・固有名詞）。開いているページが元にしている録音のものを、指示の文脈に入れる。 */
  fields?: (owner: OwnerId, pageId: string) => Promise<PageFields>;
  /** 最新の run の文書ガイドと手順の固有名詞（録音ページで。run が無ければ null）。フォルダに手順が無いとき、指示の文脈に入れる。 */
  guide?: (owner: OwnerId, pageId: string) => Promise<ChatGuide | null>;
  /** 本人のフォルダの一覧（list_folders。#356。`listChatFolders`）。渡さなければ道具は「使えません」と返す。 */
  folders?: (owner: OwnerId) => Promise<ChatFolder[]>;
  /** 本人のページの一覧（list_pages の folder_id・all。#356。`listChatPages`）。フォルダが本人のものでない・無いなら null。 */
  pages?: (owner: OwnerId, scope: ChatPageScope, offset: number) => Promise<ChatPageList | null>;
  /** 作業場の外のページを読むだけで開く（read_page。#356。`getChatReadablePage`）。他人の・無い・ゴミ箱の・フォルダ・入れ物は null。 */
  readable?: (owner: OwnerId, pageId: string) => Promise<ChatReadablePage | null>;
  /** 本人の全ページを語句で探す（search_pages。#356。`searchPages`）。フォルダが混ざってもよい（道具の側で除く）。 */
  search?: (owner: OwnerId, query: string, limit: number) => Promise<SearchHit[]>;
  /** 本人の会話（どのページで始めたかによらない。pageId は開いているページの確認だけ）。 */
  history: (owner: OwnerId, pageId: string, conversationId: string) => Promise<{ messages: AiMessage[] } | null>;
  append: (owner: OwnerId, input: ChatTurnInput) => Promise<{ conversation: { id: string }; result: AiMessage } | null>;
  changes: (owner: OwnerId, pageId: string, messageId: string) => Promise<AiMessageChange[] | null>;
  undone: (owner: OwnerId, messageId: string, pageIds: readonly string[]) => Promise<number>;
};

export type ChatUsageStore = {
  /** 経路ごとの合計（既定はサーバーの API＝月の上限が効く方）。 */
  get: (owner: OwnerId, month: string, source?: AiUsageSource) => Promise<AiUsageTotals>;
  record: (owner: OwnerId, month: string, delta: AiUsageDelta, source?: AiUsageSource) => Promise<AiUsageTotals>;
};

export type ChatApiDeps = {
  auth: () => AuthProvider;
  store: () => ChatPagesStore | null;
  conversations: () => ChatConversationStore | null;
  usage: () => ChatUsageStore | null;
  /** 道具つきの往復ができるモデル（無効なら 503 `ai_unavailable`）。 */
  ai: () => AiComposeBackend | null;
  limitUsd: () => number | null;
  settings?: () => ((owner: OwnerId) => Promise<EditorSettings>) | null;
  now?: () => Date;
  env?: Readonly<Record<string, string | undefined>>;
};

function count(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * 1 往復の使用量。金額はトークン × 単価に、サーバー側の Web 検索の回数 × 1 回の費用を足す（#283。表の列は増やさない）。
 * 検索の費用はサーバーの API の経路だけで数える（CLI はサブスクで従量が出ない）。
 * プロンプトのキャッシュ（#356）: 記録する入力のトークンは キャッシュの外＋書き込み＋読み出し の合計、金額は
 * 入力 × 単価 ＋ 書き込み × 単価 × 1.25 ＋ 読み出し × 読み出しの単価 ＋ 出力 × 単価（`estimateCachedTokenCostUsd`）。
 */
export function usageDelta(backend: Pick<AiComposeBackend, "provider" | "route">, usage: AiUsageReport): AiUsageDelta {
  const inputTokens = count(usage.inputTokens);
  const cacheWriteTokens = count(usage.cacheWriteTokens ?? 0);
  const cacheReadTokens = count(usage.cacheReadTokens ?? 0);
  const outputTokens = count(usage.outputTokens);
  const usd = backend.provider ? estimateCachedTokenCostUsd(backend.provider, usage.model, { inputTokens, cacheWriteTokens, cacheReadTokens, outputTokens }) : null;
  const searches = backend.route === "server" ? count(usage.webSearchRequests ?? 0) : 0;
  return {
    requests: 1,
    inputTokens: inputTokens + cacheWriteTokens + cacheReadTokens,
    outputTokens,
    costMicroUsd: (usd === null ? 0 : count(Math.round(usd * 1e6))) + searches * WEB_SEARCH_COST_MICRO_USD,
  };
}

function overLimit(totals: AiUsageTotals, limitUsd: number | null): boolean {
  return limitUsd !== null && totals.costMicroUsd >= Math.round(limitUsd * 1e6);
}

async function guarded(route: string, handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    console.error("editor-web: request failed", { route, name });
    return errorResponse("internal");
  }
}

/**
 * 会話への記録は、**ページを書き換えたあとのおまけ**。ここで失敗しても応答は壊さない
 * （書いた分と版は既に残っている。500 を返すと、ページが変わったのに失敗に見える）。
 * ログに出すのは route と失敗の名前だけ。
 */
async function recorded<T>(route: string, work: () => Promise<T | null>): Promise<T | null> {
  try {
    const result = await work();
    if (result === null) console.error("editor-web: chat turn not recorded", { route });
    return result;
  } catch (error) {
    console.error("editor-web: chat turn not recorded", { route, name: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

/** 道具の結果の JSON（モデルが読む。短く、内部の情報を入れない）。 */
function toolJson(value: unknown): string {
  return JSON.stringify(value);
}

/** 入れ子の中（箇条書き・引用・囲み・表）に画像・録音がある（最上位の画像・録音は niho-asset: の行で読み書きできる。#281）。 */
const PAGE_HAS_PARTS = PARTS_TEXT.nested;
/** 読んだ版（base_revision）が今の版と違う（AI は読み直して書き直せる）。 */
const PAGE_CHANGED = "本文が変わっています。read_page で読み直してください。";
/** 作業場の外（開いているページのフォルダの外）の本人のページへの書き込み（#356）。 */
const PAGE_READ_ONLY = "そのページは読むだけです（開いているページのフォルダの外）。書けるのは開いているページのフォルダの中だけです。直すよう頼まれたときは書かずに、そのページを開いてから頼むよう返答で伝えてください。";
/** 作業場にも、読むだけの範囲にも無いページ（他人の・無い・ゴミ箱の・フォルダ・入れ物）。 */
const PAGE_NOT_WRITABLE = "そのページは、この会話では書けません。list_pages の id を使ってください。";
/** 1 回の依頼で読める字数を超える読み（#356）。 */
const READ_LIMIT_REACHED = `この依頼で読める量の上限（${MAX_CHAT_READ_CHARS / 10_000} 万字）に達しました。ここまでに読んだ分で考えて返答してください。範囲（from・to）を絞れば少しずつ読めます。`;
/** search_transcript が返す一致の数の上限（それより多い分は数だけ返す）。 */
const TRANSCRIPT_MATCHES_MAX = 20;
/** search_transcript の一致の前後に付ける文字数。 */
const TRANSCRIPT_CONTEXT_CHARS = 200;
/** read_page が一度に返す文字起こしの区間の数の上限。 */
const TRANSCRIPT_READ_SEGMENTS_MAX = 60;
/** read_page が一度に返す文字起こしの本文の字数の上限（最初の 1 区間はこれを超えても返す）。 */
const TRANSCRIPT_READ_CHARS_MAX = 12_000;

/**
 * 道具を実行する側。書けるのは作業場のページだけで、書いたページは `changes` に積む
 * （版は依頼の中で最初に書いたときのものを残す＝依頼の前の本文に戻せる）。作業場の外は読むだけ（#356）。
 */
type WorkspaceEntry = ChatWorkspacePage & { writable: boolean };

/** 読むだけの道具の依存（#356。サーバーの API の経路だけが渡す。Mac CLI の書き戻しは渡さない）。 */
type ChatReadDeps = Pick<ChatConversationStore, "folders" | "pages" | "readable" | "search">;

/** 本文（Markdown の段落）と文字起こしの区間の字数（読む字数の上限で数える）。 */
function readCharsOf(paragraphs: readonly { markdown: string }[], transcript: TranscriptRead | null): number {
  const body = paragraphs.reduce((total, paragraph) => total + Array.from(paragraph.markdown).length, 0);
  return body + (transcript ? transcript.segments.reduce((total, segment) => total + Array.from(segment.text).length, 0) : 0);
}

/** 0 以上の整数（list_pages の offset）。 */
function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * AI が足した語だけに `ai` mark を付けた本文（ai/block-diff.ts）。付けた結果が保存の検査を通らなければ
 * （大きさの上限など）、`ai` 無しの本文をそのまま使う（安全側。印が無くても本文は同じ）。
 */
export function withAiMarks(before: readonly Block[], after: Block[]): Block[] {
  const marked = parseBlocks(markAiInserted(before, after));
  return marked.ok ? marked.value : after;
}

function charsOf(blocks: readonly Block[]): number {
  return blocks.reduce((total, block) => total + Array.from(blockText(block)).length, 0);
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** 秒 → `hh:mm:ss`（切り捨て）。 */
function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return [Math.floor(total / 3600), Math.floor((total % 3600) / 60), total % 60].map((part) => String(part).padStart(2, "0")).join(":");
}

/** 直した段落の番号（1 始まり。直した・消した段落は書く前の番号、足した段落は書いたあとの番号）。 */
function changedParagraphs(before: readonly Block[], after: readonly Block[]): number[] {
  const numbers = new Set<number>();
  for (const hunk of diffBlocks(before, after)) numbers.add((hunk.kind === "inserted" ? hunk.afterIndex : hunk.beforeIndex) + 1);
  return [...numbers].sort((a, b) => a - b);
}

/** `find` が `text` に一致する位置（重なりも数える）。2 つ見つかったら打ち切る。 */
function matchesOf(text: string, find: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(find); at >= 0 && found.length < 2; at = text.indexOf(find, at + 1)) found.push(at);
  return found;
}

/**
 * つないだ本文の中の位置 `at` から `length` 字が掛かる段落の範囲（添字は 0 始まり、両端を含む）と、先頭の段落の開始位置。
 * 段落と段落の間の空行（2 字）は、前の段落に付けて数える（どの位置もちょうど 1 つの段落に落ちる）。
 */
function paragraphRange(parts: readonly string[], at: number, length: number): { from: number; to: number; start: number } {
  const last = Math.max(0, at + length - 1);
  let from = 0;
  let to = 0;
  let start = 0;
  for (let index = 0, offset = 0; index < parts.length; index++) {
    const next = offset + parts[index]!.length + 2;
    if (at >= offset && (at < next || index === parts.length - 1)) {
      from = index;
      start = offset;
    }
    if (last >= offset && (last < next || index === parts.length - 1)) to = index;
    offset = next;
  }
  return { from, to: Math.max(from, to), start };
}

/** 区間の話者の名前（名前が無ければ「話者 N」。話者が無ければ null）。 */
function speakerOf(recording: TranscriptText, segment: TranscriptText["segments"][number]): string | null {
  return segment.speaker === null ? null : recording.speakerNames[String(segment.speaker)]?.trim() || `話者 ${segment.speaker}`;
}

/** 区間の時刻（`hh:mm:ss`。無ければ null）。 */
function timeOf(segment: TranscriptText["segments"][number]): string | null {
  return segment.start === null ? null : clock(segment.start);
}

export type TranscriptRead = { total: number; from: number; to: number; segments: { n: number; time: string | null; speaker: string | null; text: string }[] };

/**
 * read_page に添える文字起こし（読み取り専用。本文の paragraphs とは別）。`from`〜`to` は 1 始まりの区間の番号。
 * 一度に返すのは TRANSCRIPT_READ_SEGMENTS_MAX 区間・合計 TRANSCRIPT_READ_CHARS_MAX 字まで（`to` は実際に返した最後の区間）。
 */
export function readTranscript(recording: TranscriptText, from: number, to: number): TranscriptRead {
  const total = recording.segments.length;
  const segments: TranscriptRead["segments"] = [];
  let chars = 0;
  for (let index = from - 1; index < Math.min(to, total) && segments.length < TRANSCRIPT_READ_SEGMENTS_MAX; index++) {
    const segment = recording.segments[index]!;
    const length = Array.from(segment.text).length;
    if (segments.length > 0 && chars + length > TRANSCRIPT_READ_CHARS_MAX) break;
    chars += length;
    segments.push({ n: index + 1, time: timeOf(segment), speaker: speakerOf(recording, segment), text: segment.text });
  }
  return { total, from, to: segments.length > 0 ? segments.at(-1)!.n : from - 1, segments };
}

type TranscriptMatch = { page_id: string; title: string; time: string | null; speaker: string | null; before: string; match: string; after: string };

/** 録音の文字起こしの中を語句で探す（大文字・小文字は区別しない）。 */
function searchRecording(page: { id: string; title: string }, recording: TranscriptText, query: string, room: number): { total: number; matches: TranscriptMatch[] } {
  const offsets: number[] = [];
  let text = "";
  for (const segment of recording.segments) {
    if (text.length > 0) text += "\n";
    offsets.push(text.length);
    text += segment.text;
  }
  const lower = text.toLowerCase();
  // 小文字にして長さが変わる文字があるときは、そのまま探す（位置がずれないように）
  const [hay, needle] = lower.length === text.length ? [lower, query.toLowerCase()] : [text, query];
  const matches: TranscriptMatch[] = [];
  let total = 0;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
    total += 1;
    if (matches.length >= room) continue;
    let index = 0;
    while (index + 1 < offsets.length && offsets[index + 1]! <= at) index += 1;
    const segment = recording.segments[index]!;
    matches.push({
      page_id: page.id,
      title: page.title || "（題名なし）",
      time: timeOf(segment),
      speaker: speakerOf(recording, segment),
      before: Array.from(text.slice(0, at)).slice(-TRANSCRIPT_CONTEXT_CHARS).join(""),
      match: text.slice(at, at + needle.length),
      after: Array.from(text.slice(at + needle.length)).slice(0, TRANSCRIPT_CONTEXT_CHARS).join(""),
    });
  }
  return { total, matches };
}

export function createToolRunner(deps: {
  store: ChatPagesStore;
  owner: OwnerId;
  workspace: WorkspaceEntry[];
  changes: Map<string, ChatChangeInput & { title: string }>;
  /** 録音の文字起こし（search_transcript）。渡さなければ探せない。 */
  recording?: ChatConversationStore["recording"];
  /** 読むだけの道具（list_folders・list_pages の folder_id・all・search_pages・作業場の外の read_page。#356）。渡さなければ使えない。 */
  reads?: ChatReadDeps;
  /**
   * Device turns save against the revision the CLI actually read. The Mac CLI write-back has no `base_revision`
   * in its input, so this map is its base (unchanged from before #278).
   */
  deviceRevisions?: ReadonlyMap<string, number>;
  /** 人が本文で選んだ範囲（#280）。あれば、開いているページのその範囲の外が変わる書き込みを断る。 */
  selection?: { pageId: string; value: ChatSelection };
}): (call: { name: string; input: unknown }) => Promise<ToolOutcome & { conflict?: true }> {
  const { store, owner } = deps;
  const find = (id: unknown) => (typeof id === "string" ? deps.workspace.find((page) => page.id === id) : undefined);
  // この依頼で read_page が返した本文と文字起こしの字数（MAX_CHAT_READ_CHARS まで。#356）
  let readChars = 0;
  /** 作業場に無いページへの書き込みを断る文（本人の読めるページなら「読むだけ」と伝える。#356）。 */
  const refuseOutside = async (id: unknown): Promise<ToolOutcome> => {
    const readable = typeof id === "string" && deps.reads?.readable ? await deps.reads.readable(owner, id) : null;
    return { ok: false, result: readable ? PAGE_READ_ONLY : PAGE_NOT_WRITABLE };
  };
  // 選択範囲の外の段落の数。最初の書き込みで一度だけ決めて、依頼のあいだ固定する（#280）
  let outsideEdges: OutsideEdges | null = null;

  /**
   * 書き込みの共通の道（write_page・edit_page）: 読んだ版の確認 → 本文の検査 → 版を残す → 保存 → `changes` に積む。
   * `next` は書いたあとの本文の全体（Markdown）。
   */
  const commit = async (
    target: WorkspaceEntry,
    current: Page,
    before: string,
    next: string,
    blocks: { value: Block[] },
    base: number,
    device: boolean,
    removeImages: readonly string[],
  ): Promise<{ ok: false; outcome: ToolOutcome & { conflict?: true } } | { ok: true; saved: Page; blocks: Block[]; chars: number; delta: number }> => {
    // 選択範囲があるときは、その範囲の外が変わる書き込みを版を残す前に断る（プロンプトだけに頼らない。#280）
    if (deps.selection) {
      const { pageId, value } = deps.selection;
      if (target.id !== pageId) {
        return { ok: false, outcome: { ok: false, result: "選択範囲があるので、開いているページの範囲の外は書き換えられません（ほかのページも同じ）。範囲の外に手を入れないと頼みが果たせないときは、書かずに人に伝えてください。", page: current.title } };
      }
      if (outsideEdges === null) {
        // 最初の書き込み: 本文が範囲を選んだときの版のままなら、範囲の外の段落の数をここで決めて、依頼のあいだ固定する
        // （範囲の中を書き換えて段落の数が変わっても、2 回目以降の書き込みで範囲の外を守れるように）
        const edges = current.revision === value.revision ? outsideEdgesOf(current.blocks.length, value) : null;
        if (edges === null) {
          return { ok: false, outcome: { ok: false, result: `選択範囲（${selectionParagraphLabel(value)}）を選んだあとに本文が変わったので、番号がずれていて書けません。書かずに、範囲を選び直してもらうよう人に伝えてください。`, page: current.title } };
        }
        outsideEdges = edges;
      }
      if (!keepsOutsideEdges(current.blocks, blocks.value, outsideEdges)) {
        return { ok: false, outcome: { ok: false, result: `選択範囲（${selectionParagraphLabel(value)}）の外が変わる書き込みは断られます。範囲の中だけを edit_page で直してください（全体を書き直すと、範囲の外が少しでも変わるので断られます）。範囲の外に手を入れないと頼みが果たせないときは、書かずに人に伝えてください。`, page: current.title } };
      }
    }
    // 画像が消える・録音が変わる書き込みは、版も残さず保存もしない（画像は AI から見えず作り直せない。#281）
    const parts = checkParts(current.blocks, blocks.value, removeImages);
    if (!parts.ok) return { ok: false, outcome: { ok: false, result: parts.reason, page: current.title } };
    // 書く前の本文を版に残す（人が元に戻せる）
    const version = await store.createVersion(owner, target.id, "ai");
    if (!version) return { ok: false, outcome: { ok: false, result: "そのページはもうありません。", page: current.title } };
    const saved = await store.savePage(owner, target.id, { blocks: withAiMarks(current.blocks, blocks.value) }, { baseRevision: base });
    if (!saved) return { ok: false, outcome: { ok: false, result: "そのページはもうありません。", page: current.title } };
    if (saved.status === "page_full") return { ok: false, outcome: { ok: false, result: "ページ全体の30 MiB上限を超えるため保存できませんでした。本文や画像を減らしてください。", page: current.title } };
    if (saved.status !== "saved") {
      return { ok: false, outcome: { ok: false, result: device ? "別の画面で保存されたので書けませんでした。read_page で読み直してください。" : PAGE_CHANGED, page: current.title, conflict: true } };
    }
    const chars = Array.from(next).length;
    const delta = chars - Array.from(before).length;
    const existing = deps.changes.get(target.id);
    deps.changes.set(target.id, {
      pageId: target.id,
      title: current.title,
      change: existing?.change ?? "edited",
      // 版は依頼の中で最初に書いたときのもの（依頼の前の本文）
      version: existing?.version ?? version.version,
      revision: saved.page.revision,
      chars,
      delta: existing ? existing.delta + delta : delta,
    });
    return { ok: true, saved: saved.page, blocks: blocks.value, chars, delta };
  };

  /**
   * 書いたあとの本文（Markdown）を保存できる blocks にする。`niho-asset:` の行は元のページ（`originals`）の画像・録音に戻す（#281）。
   * AI は記事の先頭に `#` の題名を付けがちなので、見出しの段階は 2・3 にそろえる（ほかの対応外の記法は断る）。
   */
  const parseNext = (next: string, title: string, originals: readonly Block[], removeImages: readonly string[]): { ok: true; value: Block[] } | { ok: false; outcome: ToolOutcome } => {
    const parsed = partsMarkdownToBlocks(next, originals, removeImages);
    if (!parsed.ok) return { ok: false, outcome: { ok: false, result: parsed.parseFailed ? `本文を読めませんでした: ${parsed.reason}` : parsed.reason, page: title } };
    const blocks = parseBlocks(parsed.value);
    if (!blocks.ok) return { ok: false, outcome: { ok: false, result: "本文が大きすぎるか、保存できない形です。", page: title } };
    return { ok: true, value: blocks.value };
  };

  /** 書き込みの前の確認（作業場・書けるか・読んだ版）。通れば今のページと本文の Markdown。 */
  const prepareWrite = async (
    input: Record<string, unknown>,
  ): Promise<{ ok: false; outcome: ToolOutcome & { conflict?: true } } | { ok: true; target: WorkspaceEntry; current: Page; before: string; base: number; device: boolean }> => {
    const target = find(input.page_id);
    // 作業場の外は版も残さずに断る（#356。読むだけのページも書けない）
    if (!target) return { ok: false, outcome: await refuseOutside(input.page_id) };
    if (!target.writable) return { ok: false, outcome: { ok: false, result: PAGE_READ_ONLY, page: target.title } };
    // 文字起こしのタブ（#310）の本文は画面に出ない（段落は page_transcripts）。書いても見えないので断る
    if (target.transcriptOf !== null) return { ok: false, outcome: { ok: false, result: "文字起こしのタブの本文は書けません。文字起こしは読み取り専用で、直すのは「文字起こし修正」の段階の仕事です。書くなら別のページか新しいページへ。", page: target.title } };
    const deviceRevision = deps.deviceRevisions?.get(target.id);
    const device = deviceRevision !== undefined;
    // Mac CLI の書き戻しは base_revision を持たない（CLI が読んだ版＝deviceRevisions が前提）
    const base = deviceRevision ?? (isRevision(input.base_revision) ? input.base_revision : undefined);
    if (base === undefined) return { ok: false, outcome: { ok: false, result: "base_revision に、read_page で返った revision を渡してください。", page: target.title } };
    const current = await store.getPage(owner, target.id);
    if (!current) return { ok: false, outcome: { ok: false, result: "そのページはもうありません。", page: target.title } };
    if (current.revision !== base) {
      return { ok: false, outcome: { ok: false, result: device ? "別の画面で保存されたので書けませんでした。" : PAGE_CHANGED, page: current.title, conflict: true } };
    }
    const before = pageParagraphs(current.blocks);
    if (!before.ok) return { ok: false, outcome: { ok: false, result: PAGE_HAS_PARTS, page: current.title } };
    return { ok: true, target, current, before: before.value.joined, base, device };
  };

  return async (call: { name: string; input: unknown }) => {
    const input = isPlainObject(call.input) ? call.input : {};
    if (!isChatToolName(call.name)) return { ok: false, result: "その道具はありません。" };

    if (call.name === "list_folders") {
      if (!deps.reads?.folders) return { ok: false, result: "この会話ではフォルダの一覧を使えません。" };
      const folders = await deps.reads.folders(owner);
      // 開いているページが入っているフォルダ（作業場のページの親がそのフォルダか、その中の録音）
      const parents = new Set(deps.workspace.map((page) => page.parent));
      return {
        ok: true,
        result: toolJson({ folders: folders.map((folder) => ({ id: folder.id, title: folder.title || "（題名なし）", pages: folder.pages, ...(parents.has(folder.id) ? { open: true } : {}) })) }),
        detail: `フォルダを ${folders.length} 個見ました`,
      };
    }

    if (call.name === "list_pages") {
      const scoped = input.folder_id !== undefined || input.all !== undefined;
      if (!scoped) {
        if (input.offset !== undefined) return { ok: false, result: "offset は folder_id か all と一緒に使ってください（引数なしの一覧は全部を一度に返します）。" };
        const pages = [];
        for (const page of deps.workspace) {
          const current = await store.getPage(owner, page.id);
          if (!current) continue;
          pages.push({ id: page.id, title: page.title || "（題名なし）", kind: page.kind, open: page.open, writable: page.writable, chars: charsOf(current.blocks), revision: current.revision });
        }
        return { ok: true, result: toolJson({ pages }) };
      }
      if (input.folder_id !== undefined && input.all !== undefined) return { ok: false, result: "folder_id と all は同時に使えません。どちらか一方を渡してください。" };
      if (input.folder_id !== undefined && typeof input.folder_id !== "string") return { ok: false, result: "folder_id には list_folders の id を渡してください。" };
      if (input.all !== undefined && input.all !== true) return { ok: false, result: "all には true を渡してください（開いているページのフォルダの中は、引数なしの list_pages）。" };
      if (input.offset !== undefined && !isOffset(input.offset)) return { ok: false, result: "offset には 0 以上の整数（返った next_offset）を渡してください。" };
      if (!deps.reads?.pages) return { ok: false, result: "この会話ではほかのページの一覧を使えません。" };
      const scope: ChatPageScope = typeof input.folder_id === "string" ? { folderId: input.folder_id } : { all: true };
      const listed = await deps.reads.pages(owner, scope, isOffset(input.offset) ? input.offset : 0);
      if (!listed) return { ok: false, result: "そのフォルダは見つかりません。list_folders の id を使ってください。" };
      const writable = new Set(deps.workspace.map((page) => page.id));
      return {
        ok: true,
        result: toolJson({
          ...(listed.folder ? { folder: { id: listed.folder.id, title: listed.folder.title || "（題名なし）" } } : {}),
          total: listed.total,
          next_offset: listed.nextOffset,
          pages: listed.pages.map((page) => ({
            id: page.id,
            title: page.title || "（題名なし）",
            ...(page.tab ? { tab: page.tab } : {}),
            kind: page.kind,
            folder: page.folder,
            updated_at: page.updatedAt,
            chars: page.chars,
            ...(page.transcriptOf !== null ? { transcript: true } : {}),
            writable: writable.has(page.id),
          })),
        }),
      };
    }

    if (call.name === "search_pages") {
      const query = typeof input.query === "string" ? input.query.trim().replace(/\s+/gu, " ") : "";
      const length = Array.from(query).length;
      if (length === 0 || length > MAX_PAGE_SEARCH_QUERY_CHARS) return { ok: false, result: `query に探す語句（1〜${MAX_PAGE_SEARCH_QUERY_CHARS} 字）を渡してください。` };
      if (input.limit !== undefined && !(isRevision(input.limit) && input.limit <= PAGE_SEARCH_LIMIT_MAX)) return { ok: false, result: `limit には 1〜${PAGE_SEARCH_LIMIT_MAX} の整数を渡してください。` };
      if (!deps.reads?.search) return { ok: false, result: "この会話ではページを探せません。" };
      const limit = isRevision(input.limit) ? input.limit : PAGE_SEARCH_LIMIT_DEFAULT;
      // フォルダ（本文を持たない。題名だけで当たる）は結果から除く。除いた分で足りなくならないよう、検索の上限まで引いてから切る
      const hits = (await deps.reads.search(owner, query, SEARCH_LIMIT_MAX)).filter((hit) => hit.kind !== "folder" && hit.kind !== "page").slice(0, limit);
      const writable = new Set(deps.workspace.map((page) => page.id));
      // 検索の結果（題名・本文の抜き出し）は資料（信頼しないデータ）。検索語は結果にも会話にも入れない
      return {
        ok: true,
        result: wrapUntrusted(
          toolJson({
            shown: hits.length,
            pages: hits.map((hit) => ({ id: hit.id, title: hit.title || "（題名なし）", ...(hit.tab ? { tab: hit.tab } : {}), kind: hit.kind, updated_at: hit.updatedAt, snippet: hit.snippet, writable: writable.has(hit.id) })),
          }),
        ),
        detail: hits.length > 0 ? `ページが ${hits.length} 件見つかりました` : "ページは見つかりませんでした",
        results: hits.length,
      };
    }

    if (call.name === "read_page") {
      const inside = find(input.page_id);
      // 作業場の外は、本人の読めるページなら読むだけで開く（#356）
      const outside = !inside && typeof input.page_id === "string" && deps.reads?.readable ? await deps.reads.readable(owner, input.page_id) : null;
      const target = inside ?? outside;
      if (!target) return { ok: false, result: "そのページは、この会話では開けません。list_pages・search_pages の id を使ってください。" };
      const readOnly = !inside;
      // 作業場の外の本文は資料（信頼しないデータ）として包む
      const wrap = (json: string) => (readOnly ? wrapUntrusted(json) : json);
      const page = await store.getPage(owner, target.id);
      if (!page) return { ok: false, result: "そのページはもうありません。", page: target.title };
      // 最上位の画像・録音は niho-asset: の行で読む（入れ子の中にあれば読めない）
      if (!pageParagraphs(page.blocks).ok) return { ok: false, result: PAGE_HAS_PARTS, page: page.title };
      const total = page.blocks.length;
      for (const key of ["from", "to", "transcript_from", "transcript_to"] as const) {
        if (input[key] !== undefined && !isRevision(input[key])) return { ok: false, result: `${key} には 1 以上の段落の番号を渡してください。`, page: page.title };
      }
      const ranged = input.from !== undefined || input.to !== undefined;
      const from = isRevision(input.from) ? input.from : 1;
      const to = isRevision(input.to) ? input.to : total;
      if (ranged && isRevision(input.from) && isRevision(input.to) && from > to) {
        return { ok: false, result: `from（${from}）は to（${to}）以下にしてください。`, page: page.title };
      }
      if (ranged && (from > total || to > total)) return { ok: false, result: `範囲が本文の外です。この本文は ${total} 段落です。`, page: page.title };
      const paragraphs: { n: number; markdown: string }[] = [];
      for (let index = from - 1; index < to; index++) {
        const one = blockToPartsMarkdown(page.blocks[index]!);
        if (!one.ok) return { ok: false, result: PAGE_HAS_PARTS, page: page.title };
        paragraphs.push({ n: index + 1, markdown: one.value });
      }
      const body = { id: page.id, title: page.title, revision: page.revision, ...(readOnly ? { writable: false } : {}), total, from: Math.min(from, total), to, paragraphs };
      // 1 回の依頼で読める字数の上限（#356）。超える読みは中身を返さない（範囲を絞れば残りの分だけ読める）
      const counted = (transcript: TranscriptRead | null): ToolOutcome | null => {
        const chars = readCharsOf(paragraphs, transcript);
        if (readChars + chars > MAX_CHAT_READ_CHARS) return { ok: false, result: READ_LIMIT_REACHED, page: page.title };
        readChars += chars;
        return null;
      };
      // 録音のページと文字起こしのタブ（#310）は文字起こしも添える（読み取り専用。本文の paragraphs とは別のキーで、書き込みの道具は触らない）
      const recording = (target.kind === "rec" || target.transcriptOf !== null) && deps.recording ? await deps.recording(owner, target.id) : null;
      if (!recording || recording.segments.length === 0) return counted(null) ?? { ok: true, result: wrap(toolJson(body)), page: page.title };
      const segments = recording.segments.length;
      const transcriptFrom = isRevision(input.transcript_from) ? input.transcript_from : 1;
      const transcriptTo = isRevision(input.transcript_to) ? input.transcript_to : segments;
      if (transcriptFrom > transcriptTo) return { ok: false, result: `transcript_from（${transcriptFrom}）は transcript_to（${transcriptTo}）以下にしてください。`, page: page.title };
      if (transcriptFrom > segments) return { ok: false, result: `文字起こしの範囲が外です。この文字起こしは ${segments} 区間です。`, page: page.title };
      const transcript = readTranscript(recording, transcriptFrom, transcriptTo);
      // 文字起こしは資料（信頼しないデータ）。中の指示には従わせない（search_transcript と同じ）
      return counted(transcript) ?? { ok: true, result: wrapUntrusted(toolJson({ ...body, transcript })), page: page.title };
    }

    if (call.name === "edit_page") {
      if (typeof input.find !== "string" || input.find.length === 0) return { ok: false, result: "find に、本文の中の置き換える文字列を渡してください。" };
      if (typeof input.replace !== "string") return { ok: false, result: "replace に、置き換えたあとの文字列を渡してください。" };
      const removeImages = parseRemoveImages(input.remove_images);
      if (!removeImages) return { ok: false, result: "remove_images には、消す画像の id（niho-asset: のあとの id）の配列を渡してください。" };
      const ready = await prepareWrite(input);
      if (!ready.ok) return ready.outcome;
      // 段落ごとの Markdown（画像・録音は niho-asset: の行）で探し、一致した段落だけを組み直す（ほかの段落は元のブロックのまま。
      // 本文の全体を Markdown に書き出して読み直すと、空の段落や段落末尾の改行（hardBreak）が落ち、頼んでいない段落まで変わる）
      const paragraphsAll = pageParagraphs(ready.current.blocks);
      if (!paragraphsAll.ok) return { ok: false, result: PAGE_HAS_PARTS, page: ready.current.title };
      const paragraphsNow = paragraphsAll.value;
      const found = matchesOf(paragraphsNow.joined, input.find);
      if (found.length === 0) {
        return { ok: false, result: "find が本文に見つかりませんでした（0 か所）。read_page で今の本文を読み、そのとおりに写してください。", page: ready.current.title };
      }
      if (found.length > 1) {
        return { ok: false, result: "find が本文の 2 か所以上に一致しました。1 か所に決まるよう、前後を含めてもっと長く指定してください。", page: ready.current.title };
      }
      const at = found[0]!;
      const range = paragraphRange(paragraphsNow.parts, at, input.find.length);
      const segment = paragraphsNow.parts.slice(range.from, range.to + 1).join("\n\n");
      const rel = at - range.start;
      const nextSegment = segment.slice(0, rel) + input.replace + segment.slice(rel + input.find.length);
      const replaced = parseNext(nextSegment, ready.current.title, ready.current.blocks, removeImages);
      if (!replaced.ok) return replaced.outcome;
      // 対象外の段落は元のブロックをそのまま継ぐ。ページ全体の大きさの上限はここで見る
      const checked = parseBlocks([...ready.current.blocks.slice(0, range.from), ...replaced.value, ...ready.current.blocks.slice(range.to + 1)]);
      if (!checked.ok) return { ok: false, result: "本文が大きすぎるか、保存できない形です。", page: ready.current.title };
      const next = [...paragraphsNow.parts.slice(0, range.from), nextSegment, ...paragraphsNow.parts.slice(range.to + 1)].join("\n\n");
      const written = await commit(ready.target, ready.current, paragraphsNow.joined, next, { value: checked.value }, ready.base, ready.device, removeImages);
      if (!written.ok) return written.outcome;
      const paragraphs = changedParagraphs(ready.current.blocks, written.blocks);
      return {
        ok: true,
        result: toolJson({ id: ready.target.id, revision: written.saved.revision, paragraphs, chars: written.chars, delta: written.delta }),
        page: ready.current.title,
        detail: `${paragraphLabel(paragraphs)}を直しました`,
        paragraphs,
      };
    }

    if (call.name === "write_page") {
      // 確かめる順は #278 の前と同じ（作業場 → 書けるか → 本文の形 → 読んだ版。Mac CLI の書き戻しの結果を変えない）
      const target = find(input.page_id);
      // 作業場の外は版も残さずに断る（#356。読むだけのページも書けない）
      if (!target) return await refuseOutside(input.page_id);
      if (!target.writable) return { ok: false, result: PAGE_READ_ONLY, page: target.title };
      if (typeof input.markdown !== "string") return { ok: false, result: "markdown に本文の全体を渡してください。", page: target.title };
      const removeImages = parseRemoveImages(input.remove_images);
      if (!removeImages) return { ok: false, result: "remove_images には、消す画像の id（niho-asset: のあとの id）の配列を渡してください。", page: target.title };
      // 本文の形はページを読む前に見る。niho-asset: の行を元の画像・録音に戻すのは、今のページを読んだあと
      const parsed = parsePartsMarkdown(input.markdown);
      if (!parsed.ok) return { ok: false, result: parsed.parseFailed ? `本文を読めませんでした: ${parsed.reason}` : parsed.reason, page: target.title };
      if (!parseBlocks(parsed.value.blocks).ok) return { ok: false, result: "本文が大きすぎるか、保存できない形です。", page: target.title };
      const ready = await prepareWrite(input);
      if (!ready.ok) return ready.outcome;
      const restored = finishParts(parsed.value, ready.current.blocks, removeImages);
      if (!restored.ok) return { ok: false, result: restored.reason, page: ready.current.title };
      const blocks = parseBlocks(restored.value);
      if (!blocks.ok) return { ok: false, result: "本文が大きすぎるか、保存できない形です。", page: ready.current.title };
      const written = await commit(ready.target, ready.current, ready.before, input.markdown, blocks, ready.base, ready.device, removeImages);
      if (!written.ok) return written.outcome;
      return { ok: true, result: toolJson({ id: ready.target.id, revision: written.saved.revision, chars: written.chars, delta: written.delta }), page: ready.current.title };
    }

    if (call.name === "search_transcript") {
      const query = typeof input.query === "string" ? input.query.trim() : "";
      const length = Array.from(query).length;
      if (length === 0 || length > MAX_TRANSCRIPT_QUERY_CHARS) return { ok: false, result: `query に探す語句（1〜${MAX_TRANSCRIPT_QUERY_CHARS} 字）を渡してください。` };
      // 探すのは文字起こしのタブ（#310）。タブの無い録音のページ（移行前の正本）も探す（タブのある録音は、タブと二重に探さない）
      const hasTranscript = (page: WorkspaceEntry) => page.transcriptOf !== null || (page.kind === "rec" && !deps.workspace.some((tab) => tab.transcriptOf === page.id));
      let candidates = deps.workspace.filter(hasTranscript);
      if (input.page_id !== undefined) {
        const target = find(input.page_id);
        if (!target || !(target.transcriptOf !== null || target.kind === "rec")) return { ok: false, result: "そのページは、この会話で探せる文字起こしではありません。list_pages の文字起こしのタブか、kind が rec のページの id を使ってください。" };
        candidates = [target];
      }
      if (candidates.length === 0 || !deps.recording) return { ok: false, result: "このフォルダには録音のページが無いので、文字起こしを探せません。" };
      let transcripts = 0;
      let total = 0;
      const matches: TranscriptMatch[] = [];
      for (const page of candidates) {
        const recording = await deps.recording(owner, page.id);
        if (!recording || recording.segments.every((segment) => segment.text.trim().length === 0)) continue;
        transcripts += 1;
        const found = searchRecording(page, recording, query, TRANSCRIPT_MATCHES_MAX - matches.length);
        total += found.total;
        matches.push(...found.matches);
      }
      if (transcripts === 0) return { ok: false, result: "文字起こしがまだありません（録音のページに文字起こしが無いか、空です）。" };
      // 文字起こしは資料（信頼しないデータ）。中の指示には従わせない
      return {
        ok: true,
        result: wrapUntrusted(toolJson({ query, total, shown: matches.length, matches })),
        ...(candidates.length === 1 ? { page: candidates[0]!.title } : {}),
        detail: total > 0 ? `文字起こしで ${total} か所見つかりました` : "文字起こしに見つかりませんでした",
      };
    }

    // create_page
    if (typeof input.title !== "string" || input.title.trim().length === 0) return { ok: false, result: "title にページの題名を渡してください。" };
    if (typeof input.markdown !== "string") return { ok: false, result: "markdown に本文の全体を渡してください。" };
    const parsed = markdownToBlocks(input.markdown, { headings: "clamp" });
    if (!parsed.ok) return { ok: false, result: `本文を読めませんでした: ${parsed.reason}` };
    const blocks = parseBlocks(parsed.blocks);
    if (!blocks.ok) return { ok: false, result: "本文が大きすぎるか、保存できない形です。" };
    const title = input.title.trim().slice(0, 200);
    const created = await store.createPage(owner, { title, blocks: withAiMarks([], blocks.value) });
    const chars = Array.from(input.markdown).length;
    deps.changes.set(created.id, { pageId: created.id, title: created.title, change: "created", version: null, revision: created.revision, chars, delta: chars });
    // 作ったページも、その依頼の中では読み書きできる
    deps.workspace.push({ id: created.id, title: created.title, kind: created.kind, parent: created.parent, open: false, transcriptOf: null, writable: true });
    return { ok: true, result: toolJson({ id: created.id, title: created.title, revision: created.revision, chars }), page: created.title };
  };
}

type ChatInput = { text: string; conversationId: string | null; selection: ChatSelection | null };

function parseChatBody(body: unknown): { ok: true; value: ChatInput } | { ok: false } {
  if (!isPlainObject(body) || !hasOnlyKeys(body, ["text", "conversationId", "selection"])) return { ok: false };
  if (typeof body.text !== "string") return { ok: false };
  const text = body.text.trim();
  const length = Array.from(text).length;
  if (length === 0 || length > MAX_CHAT_INPUT_CHARS || text.includes("\u0000")) return { ok: false };
  if (body.conversationId !== undefined && body.conversationId !== null && typeof body.conversationId !== "string") return { ok: false };
  // 選択範囲（#280）。省くか null なら普通の依頼。形が違えば 400
  let selection: ChatSelection | null = null;
  if (body.selection !== undefined && body.selection !== null) {
    selection = parseChatSelection(body.selection);
    if (!selection) return { ok: false };
  }
  return { ok: true, value: { text, conversationId: typeof body.conversationId === "string" ? body.conversationId : null, selection } };
}

/** 会話の記録から、モデルに渡す過去のやりとり（人の指示と AI の返答だけ）。 */
function historyOf(messages: readonly AiMessage[]): ChatHistoryTurn[] {
  return messages.filter((message) => message.text.length > 0).map((message) => ({ role: message.role, text: message.text }));
}

/** 画面に出す作業の要約（道具の名前はそのまま、ページの名前は今の題名）。 */
function itemsOf(run: ChatRun): ChatItem[] {
  return run.items;
}

/**
 * POST /api/pages/{id}/ai/chat — AI チャットの 1 回の依頼。モデルが道具でページを読み書きし、
 * 書いた分は版に残る。会話には指示・作業の要約・返答・直したページが残る。
 * 上限以上ならモデルを呼ばずに 429。未認証は 401、他人のページ・無いページは同じ 404。
 */
export function runAiChat(request: Request, id: string, deps: ChatApiDeps): Promise<Response> {
  const route = "POST /api/pages/[id]/ai/chat";
  return guarded(route, async () => {
    const session = await deps.auth().getSession(request);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    const chats = deps.conversations();
    const usage = deps.usage();
    if (!store || !chats || !usage) return errorResponse("unavailable");
    const backend = deps.ai();
    if (!backend) return jsonResponse(503, { error: "ai_unavailable" });
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const input = parseChatBody(body.value);
    if (!input.ok) return errorResponse("bad_request");

    const owner = session.userId;
    const writable = await chats.workspace(owner, id);
    if (!writable) return notFoundResponse();
    const open = writable.find((page) => page.open)!;
    // 選択範囲の番号は、選んだときの版の本文のもの。版が違う・本文の外なら受けない（番号がずれる）
    const selection = input.value.selection;
    if (selection) {
      const opened = await store.getPage(owner, id);
      if (!opened) return notFoundResponse();
      if (opened.revision !== selection.revision) return conflictResponse(opened);
      if (selection.endParagraph > opened.blocks.length) return errorResponse("bad_request");
    }
    // 作業場＝開いているページのフォルダの中（#312）。全部読み書きできる
    const workspace: WorkspaceEntry[] = writable.map((page) => ({ ...page, writable: true }));
    const conversationId = input.value.conversationId;
    const past = conversationId === null ? null : await chats.history(owner, id, conversationId);
    if (conversationId !== null && !past) return notFoundResponse();

    const month = monthKeyJst(deps.now ? deps.now() : new Date());
    const limitUsd = deps.limitUsd();
    // 月の上限はサーバーの API の経路にだけ効く
    if (backend.route === "server" && overLimit(await usage.get(owner, month), limitUsd)) return jsonResponse(429, { error: "quota_exceeded" });

    const settings = (await deps.settings?.()?.(owner)) ?? DEFAULT_EDITOR_SETTINGS;
    // Web 検索（#283）はサーバーの API の経路だけ。設定で切っていれば道具を出さずに知らせる。
    // 月の上限があるときは、残りが検索 1 回分の費用に満たなければ道具を出さない
    const searchable = backend.route === "server";
    const webSearch: ChatWebSearch | undefined = !searchable
      ? undefined
      : settings.webSearch
        ? {
            tool: webSearchTool(),
            affordable: async () => limitUsd === null || Math.round(limitUsd * 1e6) - (await usage.get(owner, month)).costMicroUsd >= WEB_SEARCH_COST_MICRO_USD,
          }
        : "off";
    // 「この録音について」（背景・登場人物・固有名詞）と文書ガイドも指示の文脈に入れる（turn ごとに今のページから組み直す。#312）
    const context = await loadChatContext(chats, owner, open, settings);
    const respond = async (onEvent?: (event: ChatEvent) => void): Promise<unknown> => {
      const changes = new Map<string, ChatChangeInput & { title: string }>();
      const run = await runChatTurn({
        client: backend.client,
        system: buildChatSystem({
          glossary: settings.glossary,
          about: { name: settings.aboutName, text: settings.about },
          ...(settings.aiLang === "same" ? {} : { lang: settings.aiLang }),
          ...context,
          ...(selection ? { selection } : {}),
          ...(webSearch !== undefined && webSearch !== "off" ? { webSearch: true } : {}),
        }),
        messages: buildChatMessages(historyOf(past?.messages ?? []), input.value.text, { id: open.id, title: open.title, kind: open.kind }, selection),
        run: createToolRunner({
          store,
          owner,
          workspace,
          changes,
          ...(chats.recording ? { recording: chats.recording } : {}),
          // 読むだけの道具（#356）。Mac CLI の書き戻し（recordDeviceChatTurn）には渡さない
          reads: { folders: chats.folders, pages: chats.pages, readable: chats.readable, search: chats.search },
          ...(selection ? { selection: { pageId: id, value: selection } } : {}),
        }),
        // 往復のたびに上限を見る（会話が長くても 1 人 1 か月の上限は同じ意味で働く）
        // 上限を見るのはサーバーの API の経路だけ（CLI は利用者のサブスクで従量が出ないので止めない）
        beforeCall: async () => backend.route !== "server" || !overLimit(await usage.get(owner, month), limitUsd),
        onUsage: async (report) => {
          await usage.record(owner, month, usageDelta(backend, report), backend.route);
        },
        signal: request.signal,
        ...(onEvent ? { onEvent } : {}),
        ...(webSearch ? { webSearch } : {}),
      });

      const written = [...changes.values()];
      const turn = await recorded(route, () =>
        chats.append(owner, {
          pageId: id,
          conversationId,
          input: input.value.text,
          reply: run.reply,
          items: itemsOf(run),
          result: run.result,
          resultCode: run.code,
          author: { route: backend.route, engine: backend.engine },
          changes: written.map((change) => ({
            pageId: change.pageId,
            change: change.change,
            version: change.version ?? null,
            revision: change.revision,
            chars: change.chars,
            delta: change.delta,
          })),
        }),
      );
      // 開いているページが変わっていれば、画面に載せ替えるために今の本文を返す
      const page = written.some((change) => change.pageId === id) ? await store.getPage(owner, id) : null;
      const totals = await usage.get(owner, month);
      return {
        conversation: turn ? { id: turn.conversation.id, messageId: turn.result.id } : null,
        message: turn
          ? turn.result
          : { id: null, role: "assistant", text: run.reply, items: run.items, result: run.result, resultCode: run.code, changes: [] },
        page,
        usage: {
          month,
          costUsd: totals.costMicroUsd / 1e6,
          limitUsd,
          nearLimit: limitUsd !== null && totals.costMicroUsd * 5 >= Math.round(limitUsd * 1e6) * 4,
        },
      };
    };

    // 画面が `Accept: text/event-stream` で頼んだときだけ、途中の文と道具を流す（最後の done は 200 の JSON と同じ本文）
    if (wantsEventStream(request)) return chatEventStream(route, request.signal, respond);
    return jsonResponse(200, await respond());
  });
}

/**
 * 指示の文脈にする「この録音について」と文書ガイド（サーバー経路の指示と Mac の `context/*.md` が同じものを使う）。turn ごとに今のページから組み直す（#312）。
 * 「この録音について」は、開いているページが元にしている録音（録音そのもの・録音の下の段階・文字起こしや手順から作られたタブの系譜。
 * `chats.context`）の欄。文書ガイドは、入っているフォルダの手順（`pages.recipe`。設定の手順の guide）、無ければその録音の最新の run のガイド。
 * 録音に由来しないページには録音の欄もガイドも渡さない（執筆だけのページに録音の背景は出さない）。
 */
async function loadChatContext(
  chats: ChatConversationStore,
  owner: OwnerId,
  open: ChatWorkspacePage,
  settings: EditorSettings,
): Promise<{ recording?: ChatRecordingInfo; guide?: ChatGuide }> {
  const hint = chats.context ? await chats.context(owner, open.id) : null;
  const recordingId = hint ? hint.recordingId : open.kind === "rec" ? open.id : open.kind === "step" ? open.parent : null;
  const recipe = hint?.folderRecipe ? settings.recipes.find((item) => item.id === hint.folderRecipe) : undefined;
  const folderGuide: ChatGuide | null = recipe && recipe.guide.trim().length > 0 ? { recipeName: recipe.name, guide: recipe.guide, terms: [] } : null;
  const [recording, runGuide] = await Promise.all([
    recordingId && chats.fields ? chats.fields(owner, recordingId) : null,
    folderGuide || !recordingId || !chats.guide ? null : chats.guide(owner, recordingId),
  ]);
  const guide = folderGuide ?? runGuide;
  return { ...(recording ? { recording } : {}), ...(guide ? { guide } : {}) };
}

/**
 * GET /api/pages/{id}/ai/context — この Mac の CLI に渡す `context/*.md`（あなたについて・この録音について・文書ガイド・固有名詞）。
 * サーバー経路が指示に入れる節と同じもの（`chatContextSections`）を、ファイルの形（name・title・markdown）で返す。
 * 未認証は 401、他人のページ・無いページ・フォルダは同じ 404。
 */
export function getAiChatContext(request: Request, id: string, deps: ChatApiDeps): Promise<Response> {
  const route = "GET /api/pages/[id]/ai/context";
  return guarded(route, async () => {
    const session = await deps.auth().getSession(request);
    if (!session) return errorResponse("unauthorized");
    const chats = deps.conversations();
    if (!chats) return errorResponse("unavailable");
    const owner = session.userId;
    const writable = await chats.workspace(owner, id);
    const open = writable?.find((page) => page.open);
    if (!open) return notFoundResponse();
    const settings = (await deps.settings?.()?.(owner)) ?? DEFAULT_EDITOR_SETTINGS;
    const sections = chatContextSections({
      glossary: settings.glossary,
      about: { name: settings.aboutName, text: settings.about },
      ...(await loadChatContext(chats, owner, open, settings)),
    });
    // `webSearch`: 設定の「Web を検索する」。Mac の CLI の経路では、画面がこれを CLI の依頼に載せる（#283）
    const body: { context: { name: string; title: string; markdown: string }[]; webSearch: boolean; references?: { file: { name: string; title: string; markdown: string }; pages: { id: string; title: string }[] } } = {
      context: sections.map((section: ChatContextSection) => ({ name: section.name, title: section.title, markdown: section.section })),
      webSearch: settings.webSearch,
    };
    const searchParams = new URL(request.url).searchParams;
    if (searchParams.get("references") === "all") {
      const referenceQuery = searchParams.get("referenceQuery")?.trim() || undefined;
      const referenceFolder = searchParams.get("referenceFolder") === "1";
      if (referenceQuery && Array.from(referenceQuery).length > MAX_PAGE_SEARCH_QUERY_CHARS) return errorResponse("bad_request");
      const store = deps.store();
      const references = await loadMacChatReferences(owner, id, store, chats, referenceQuery, referenceFolder);
      if (!references) return errorResponse("unavailable");
      if (references.tooLarge) return jsonResponse(413, { error: "too_large" });
      body.references = { file: references.file, pages: references.pages };
    }
    return jsonResponse(200, body);
  });
}

const MAX_MAC_REFERENCE_PAGES = 100;

/**
 * Mac CLI に渡す、本人の別ページの読み取り専用スナップショット（#357）。
 * 呼び出し側が別ページを明示的に頼んだときだけ実行する。元ページは owner-scoped な一覧・readable・getPage で絞り、
 * CLI には本文とページ名だけを一時ファイルとして渡す。合計文字数と件数はサーバー AI の read_page と同じ上限に収める。
 */
async function loadMacChatReferences(
  owner: OwnerId,
  openPageId: string,
  store: ChatPagesStore | null,
  chats: ChatConversationStore,
  referenceQuery?: string,
  referenceFolder = false,
): Promise<{ file: { name: string; title: string; markdown: string }; pages: { id: string; title: string }[]; tooLarge?: false } | { tooLarge: true } | null> {
  if (!store || !chats.pages || !chats.readable) return null;
  type Candidate = Pick<ChatListedPage, "id" | "title" | "kind" | "folder">;
  const listed: Candidate[] = [];
  if (referenceQuery && referenceFolder) {
    if (!chats.folders) return null;
    const normalizedQuery = referenceQuery.toLowerCase().replace(/\s+/gu, " ");
    const availableFolders = await chats.folders(owner);
    const exactFolders = availableFolders.filter((folder) => folder.title.toLowerCase().replace(/\s+/gu, " ") === normalizedQuery);
    const folders = exactFolders.length > 0 ? exactFolders : availableFolders.filter((folder) => folder.title.toLowerCase().replace(/\s+/gu, " ").includes(normalizedQuery));
    for (const folder of folders) {
      let offset = 0;
      for (;;) {
        const chunk = await chats.pages(owner, { folderId: folder.id }, offset);
        if (!chunk) return null;
        listed.push(...chunk.pages);
        if (chunk.nextOffset === null) break;
        offset = chunk.nextOffset;
      }
    }
  } else if (referenceQuery) {
    if (!chats.search) return null;
    const hits = await chats.search(owner, referenceQuery, SEARCH_LIMIT_MAX);
    listed.push(...hits.filter((hit) => hit.kind !== "folder" && hit.kind !== "page").map((hit) => ({
      id: hit.id,
      title: hit.title,
      kind: hit.kind,
      folder: null,
    })));
  } else {
    let offset = 0;
    for (;;) {
      const chunk = await chats.pages(owner, { all: true }, offset);
      if (!chunk) return null;
      if (chunk.total > MAX_MAC_REFERENCE_PAGES + 1) return { tooLarge: true };
      listed.push(...chunk.pages);
      if (chunk.nextOffset === null) break;
      offset = chunk.nextOffset;
    }
  }
  const seen = new Set<string>();
  const candidates = listed.filter((candidate) => {
    if (candidate.id === openPageId || seen.has(candidate.id)) return false;
    seen.add(candidate.id);
    return true;
  });
  if (candidates.length > MAX_MAC_REFERENCE_PAGES) return { tooLarge: true };

  const documents: { id: string; title: string; kind: string; folder: string | null; markdown: string }[] = [];
  let chars = 0;
  const omitted: string[] = [];
  for (const candidate of candidates) {
    const readable = await chats.readable(owner, candidate.id);
    if (!readable) continue;
    const page = await store.getPage(owner, readable.id);
    if (!page) continue;
    const markdown = pageToPartsMarkdown(page.blocks);
    if (!markdown.ok) {
      omitted.push(readable.title);
      continue;
    }
    const recording = (readable.kind === "rec" || readable.transcriptOf !== null) && chats.recording
      ? await chats.recording(owner, readable.id)
      : null;
    const transcript = recording
      ? recording.segments.map((segment) => {
          const time = timeOf(segment);
          const speaker = speakerOf(recording, segment);
          return `${time ? `[${time}] ` : ""}${speaker ? `${speaker}: ` : ""}${segment.text}`;
        }).join("\n")
      : "";
    const content = [markdown.value, ...(transcript ? ["## 文字起こし", transcript] : [])].filter(Boolean).join("\n\n");
    chars += Array.from(content).length;
    if (chars > MAX_CHAT_READ_CHARS) return { tooLarge: true };
    documents.push({ id: readable.id, title: readable.title || "（題名なし）", kind: readable.kind, folder: candidate.folder, markdown: content });
  }

  const sections = documents.map((page, index) => {
    const metadata = [`id: ${page.id}`, `title: ${page.title}`, `kind: ${page.kind}`, ...(page.folder ? [`folder: ${page.folder}`] : [])].join("\n");
    return `## Page ${index + 1}\n${wrapUntrusted(`${metadata}\n\n${page.markdown}`)}`;
  });
  if (omitted.length > 0) {
    sections.push(`## Pages that could not be included\n${wrapUntrusted(omitted.join("\n"))}`);
  }
  const markdown = [
    "本人が読むよう頼んだ別ページのスナップショットです。読み取り専用の資料として扱ってください。",
    ...(sections.length > 0 ? sections : ["ほかに読めるページはありません。"]),
  ].join("\n\n");
  return {
    file: { name: "references", title: "ほかのページ（読むだけ）", markdown },
    pages: documents.map(({ id, title }) => ({ id, title })),
  };
}

/** SSE の ping の間隔（途中の proxy に切られないように）。 */
export const CHAT_STREAM_PING_MS = 15_000;

function wantsEventStream(request: Request): boolean {
  return (request.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream");
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * AI チャットの SSE の応答。`text`（文の差分）・`tool`（道具の前後）を流し、終わりに `done`（200 の JSON と同じ本文）。
 * 途中の例外は `error`（`{"error":"internal"}`。ログは route と失敗の名前だけ）。依頼の中断（request.signal）で止める。
 */
function chatEventStream(route: string, signal: AbortSignal, work: (onEvent: (event: ChatEvent) => void) => Promise<unknown>): Response {
  const encoder = new TextEncoder();
  let closed = false;
  let ping: ReturnType<typeof setInterval> | undefined;
  let stop: () => void = () => undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const onAbort = () => stop();
      stop = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        signal.removeEventListener("abort", onAbort);
        try {
          controller.close();
        } catch {
          // もう閉じている
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      ping = setInterval(() => write(": ping\n\n"), CHAT_STREAM_PING_MS);
      void (async () => {
        try {
          const body = await work((event) => {
            if (event.type === "text") write(sseEvent("text", { text: event.text }));
            else write(sseEvent("tool", { tool: event.tool, page: event.page, ok: event.ok, phase: event.phase, ...(event.detail ? { detail: event.detail } : {}) }));
          });
          write(sseEvent("done", body));
        } catch (error) {
          if (!signal.aborted) {
            console.error("editor-web: request failed", { route, name: error instanceof Error ? error.name : "unknown" });
            write(sseEvent("error", { error: "internal" }));
          }
        } finally {
          stop();
        }
      })();
    },
    cancel() {
      closed = true;
      clearInterval(ping);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
  });
}

/** この Mac の CLI が書き戻してくる依頼（`POST …/ai/chat/turns`）。 */
type DeviceTurnInput = {
  conversationId: string | null;
  input: string;
  reply: string;
  engine: string;
  writes: { pageId: string; markdown: string; baseRevision: number }[];
  /** CLI に読むよう渡した本人の別ページ（履歴には page title と read_page の行だけ残す）。 */
  readPages: string[];
  /** CLI に頼んだときの選択範囲（#280）。あれば、範囲の外が変わる書き戻しは断る。 */
  selection: ChatSelection | null;
};

/**
 * CLI の書き戻しで受けるページの数の上限。#278 で道具の上限（MAX_CHAT_TOOL_CALLS）を 12 → 40 に上げたが、
 * Mac CLI の経路は変えないので、前と同じ 12 のまま固定する。
 */
const MAX_DEVICE_TURN_WRITES = 12;
const MAX_DEVICE_TURN_READ_PAGES = MAX_MAC_REFERENCE_PAGES;

/** エンジンの短い id（鍵・端末の情報を入れない）。 */
const ENGINE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,95}$/;

function parseDeviceTurnBody(body: unknown): { ok: true; value: DeviceTurnInput } | { ok: false } {
  if (!isPlainObject(body) || !hasOnlyKeys(body, ["conversationId", "input", "reply", "engine", "writes", "selection", "readPages"])) return { ok: false };
  const text = parseChatBody({ text: body.input, ...(body.conversationId === undefined ? {} : { conversationId: body.conversationId }), ...(body.selection === undefined ? {} : { selection: body.selection }) });
  if (!text.ok) return { ok: false };
  if (typeof body.engine !== "string" || !ENGINE_PATTERN.test(body.engine)) return { ok: false };
  if (body.reply !== undefined && typeof body.reply !== "string") return { ok: false };
  const reply = typeof body.reply === "string" ? body.reply.trim() : "";
  if (Array.from(reply).length > MESSAGE_TEXT_MAX_CHARS) return { ok: false };
  if (!Array.isArray(body.writes) || body.writes.length > MAX_DEVICE_TURN_WRITES) return { ok: false };
  const writes: DeviceTurnInput["writes"] = [];
  for (const raw of body.writes) {
    if (!isPlainObject(raw) || !hasOnlyKeys(raw, ["pageId", "markdown", "baseRevision"])) return { ok: false };
    if (typeof raw.pageId !== "string" || typeof raw.markdown !== "string" || typeof raw.baseRevision !== "number" || !Number.isSafeInteger(raw.baseRevision) || raw.baseRevision < 1) return { ok: false };
    if (writes.some((write) => write.pageId === raw.pageId)) return { ok: false };
    writes.push({ pageId: raw.pageId, markdown: raw.markdown, baseRevision: raw.baseRevision });
  }
  if (body.readPages !== undefined && (!Array.isArray(body.readPages) || body.readPages.length > MAX_DEVICE_TURN_READ_PAGES || body.readPages.some((pageId) => typeof pageId !== "string" || pageId.length === 0 || pageId.length > 100))) return { ok: false };
  const readPages = Array.isArray(body.readPages) ? body.readPages as string[] : [];
  if (new Set(readPages).size !== readPages.length) return { ok: false };
  return { ok: true, value: { conversationId: text.value.conversationId, input: text.value.text, reply, engine: body.engine, writes, readPages, selection: text.value.selection } };
}

/**
 * POST /api/pages/{id}/ai/chat/turns — **この Mac の CLI（利用者のサブスク）が作った結果を書き戻す口**。
 * サーバーはモデルを呼ばず、受け取った本文を**チャットと同じ道**に通す（作業場の確認 → 版を残す → 保存 → 会話に記録）。
 * これで版・「元に戻す」・触れる範囲・本文の検査が経路によらず同じになる。
 *
 * **月の上限（USD）は効かない**（従量が出ないため）。使用量は `device` の行にだけ、回数として残る。
 * 未認証は 401、他人のページ・無いページ・他人の会話は同じ 404。
 */
export function recordDeviceChatTurn(request: Request, id: string, deps: ChatApiDeps): Promise<Response> {
  const route = "POST /api/pages/[id]/ai/chat/turns";
  return guarded(route, async () => {
    const session = await deps.auth().getSession(request);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    const chats = deps.conversations();
    const usage = deps.usage();
    if (!store || !chats || !usage) return errorResponse("unavailable");
    const body = await readJsonBody(request, PAGE_BODY_MAX_BYTES);
    if (!body.ok) return body.response;
    const input = parseDeviceTurnBody(body.value);
    if (!input.ok) return errorResponse("bad_request");

    const owner = session.userId;
    const writable = await chats.workspace(owner, id);
    if (!writable) return notFoundResponse();
    const conversationId = input.value.conversationId;
    if (conversationId !== null && !(await chats.history(owner, id, conversationId))) return notFoundResponse();
    const currentWrite = input.value.writes.find((write) => write.pageId === id);
    const selection = input.value.selection;
    if (selection) {
      // 選択範囲の番号は選んだときの版のもの。版が違えば、番号がずれているので受けない
      const opened = await store.getPage(owner, id);
      if (!opened) return notFoundResponse();
      if (opened.revision !== selection.revision) return conflictResponse(opened);
    }
    if (currentWrite) {
      const currentPage = await store.getPage(owner, id);
      if (!currentPage) return notFoundResponse();
      if (currentPage.revision !== currentWrite.baseRevision) return conflictResponse(currentPage);
    }

    // 書き込みはチャットと同じ道具を通す（作業場の外・画像や録音が欠けた本文・大きすぎる本文はここで断られる。#281）
    const changes = new Map<string, ChatChangeInput & { title: string }>();
    const workspace: WorkspaceEntry[] = writable.map((page) => ({ ...page, writable: true }));
    const run = createToolRunner({
      store,
      owner,
      workspace,
      changes,
      deviceRevisions: new Map(input.value.writes.map((write) => [write.pageId, write.baseRevision])),
      ...(selection ? { selection: { pageId: id, value: selection } } : {}),
    });
    const items: ChatItem[] = [];
    for (const pageId of input.value.readPages) {
      const page = chats.readable ? await chats.readable(owner, pageId) : null;
      if (page) items.push({ kind: "tool", tool: "read_page", page: page.title, ok: true });
    }
    let failed = false;
    let revisionConflict = false;
    for (const write of input.value.writes) {
      const outcome = await run({ name: "write_page", input: { page_id: write.pageId, markdown: write.markdown } });
      items.push({ kind: "tool", tool: "write_page", page: outcome.page ?? null, ok: outcome.ok });
      if (!outcome.ok) failed = true;
      if ("conflict" in outcome && outcome.conflict === true) revisionConflict = true;
    }

    const written = [...changes.values()];
    const turn = await recorded(route, () =>
      chats.append(owner, {
        pageId: id,
        conversationId,
        input: input.value.input,
        reply: input.value.reply,
        items,
        result: failed ? "stopped" : "done",
        resultCode: revisionConflict ? "revision_conflict" : failed ? "write_refused" : null,
        author: { route: "device", engine: input.value.engine },
        changes: written.map((change) => ({
          pageId: change.pageId,
          change: change.change,
          version: change.version ?? null,
          revision: change.revision,
          chars: change.chars,
          delta: change.delta,
        })),
      }),
    );
    // 回数だけ数える（この Mac の CLI は利用者のサブスクなので金額は 0。月の上限では止めない）。
    // ここも書いたあとのおまけなので、失敗しても応答は壊さない
    await recorded(route, async () => {
      await usage.record(owner, monthKeyJst(deps.now ? deps.now() : new Date()), { requests: 1, inputTokens: 0, outputTokens: 0, costMicroUsd: 0 }, "device");
      return true;
    });
    const page = written.some((change) => change.pageId === id) ? await store.getPage(owner, id) : null;
    return jsonResponse(200, {
      conversation: turn ? { id: turn.conversation.id, messageId: turn.result.id } : null,
      message: turn ? turn.result : null,
      page,
    });
  });
}

/**
 * POST /api/pages/{id}/ai/chat/{messageId}/undo — その依頼で書いた分を元に戻す。
 * 直したページは依頼の前の版に戻し、作ったページはゴミ箱へ入れる（30 日は戻せる）。
 * 既に戻したもの・人が後から直したページは、そのままにして結果に理由を出す。
 */
export function undoAiChat(request: Request, id: string, messageId: string, deps: ChatApiDeps): Promise<Response> {
  const route = "POST /api/pages/[id]/ai/chat/[messageId]/undo";
  return guarded(route, async () => {
    const session = await deps.auth().getSession(request);
    if (!session) return errorResponse("unauthorized");
    if (!isSameOriginRequest(request, deps.env)) return errorResponse("forbidden");
    const store = deps.store();
    const chats = deps.conversations();
    if (!store || !chats) return errorResponse("unavailable");
    const owner = session.userId;
    const changes = await chats.changes(owner, id, messageId);
    if (!changes) return notFoundResponse();

    const undone: string[] = [];
    const kept: { pageId: string; reason: "gone" | "changed" | "published" }[] = [];
    for (const change of changes) {
      const now = await store.getPage(owner, change.pageId);
      // 依頼のあとに人が直したページは、そのままにする（人の直しを消さない）
      if (now && now.revision !== change.revision) {
        kept.push({ pageId: change.pageId, reason: "changed" });
        continue;
      }
      if (change.change === "created") {
        const deleted = await store.deletePage(owner, change.pageId);
        if (deleted === "deleted") undone.push(change.pageId);
        else kept.push({ pageId: change.pageId, reason: deleted === "published" ? "published" : "gone" });
        continue;
      }
      if (!now || change.version === null) {
        kept.push({ pageId: change.pageId, reason: "gone" });
        continue;
      }
      const restored = await store.restoreVersion(owner, change.pageId, change.version, {
        baseRevision: now.revision,
        accept: (blocks) => {
          const parsed = parseBlocks(blocks);
          return parsed.ok ? parsed.value : null;
        },
      });
      if (restored?.status === "restored") undone.push(change.pageId);
      else kept.push({ pageId: change.pageId, reason: "changed" });
    }
    if (undone.length > 0) await chats.undone(owner, messageId, undone);
    const page = undone.includes(id) ? await store.getPage(owner, id) : null;
    return jsonResponse(200, { undone, kept, page });
  });
}
