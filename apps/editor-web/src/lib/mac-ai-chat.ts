import { MODEL_OPTIONS, effortRule, fitEffort, type Effort, type EffortRule } from "@niho/docs-core";
import type { ShellBridge } from "niho-desktop-bridge/shell-bridge";
import type { AiChatEvent } from "./ai-client";
import { isShellError, type ShellAiEffort, type ShellAiEngine, type ShellAiEngineName, type ShellAiEvent, type ShellAiTurn } from "niho-desktop-bridge/shell-contract";

export const MAC_ENGINE_LABELS: Readonly<Record<ShellAiEngineName, string>> = {
  "cli:claude-code": "Claude Code",
  "cli:codex": "Codex CLI",
  "cli:antigravity": "Antigravity CLI",
};

export const MAC_AI_ERROR_TEXT = {
  unavailable: "この Mac に CLI がありません。導入してから状態を読み直してください。",
  auth: "CLI のログインが必要です。入力欄の下の実行先を開き、表示された案内に従ってログインしてください。",
  busy: "この会話の CLI が動いています。終わってからもう一度お試しください。",
  too_large: "このページは Mac の CLI に渡せる大きさを超えています。本文を短くしてください。",
  unreadable: "このページの本文を CLI 用の文書にできません。箇条書き・引用・囲み・表の中に画像や録音があるページは、この経路では編集できません（それ以外の場所の画像は残したまま文章を直せます）。",
  aborted: "中止しました。ページには反映していません。",
  incomplete: "CLI が書き切れませんでした。ページには反映していません。",
  page_removed: "CLI が文書を削除したため、ページには反映していません。",
  extra_files: "CLI が別のファイルを作ったため、ページには反映していません。",
  invalid_result: "CLI の結果を確認できませんでした。ページには反映していません。",
  edited: "CLI の作業中にページが編集されました。結果は保存せず、もう一度頼んでください。",
  blocked: "CLI を許可した範囲（文書の書き換えだけ）で動かせなかったため止めました。ページには反映していません。もう一度試すか、CLI を更新するか、別の AI を選んでください。",
  cli_version: "この Mac の CLI の版に、NIHO editor の Mac アプリがまだ対応していません。ページには反映していません。別の AI を選ぶか、Mac アプリの更新を待ってから、もう一度試してください。",
  usage_limit: "CLI の利用上限に達しました。ページには反映していません。時間をおいてから、もう一度お試しください。",
  model: "選んだモデルをこの CLI で使えませんでした。ページには反映していません。別のモデルを選んでください。",
  timed_out: "CLI が時間内に終わりませんでした。ページには反映していません。",
  session: "CLI で前の会話の続きを見つけられませんでした。ページには反映していません。新しい会話で頼んでください。",
  failed: "CLI の依頼を終えられませんでした。ページには反映していません。",
  context: "文書ガイドなど、AI に渡す資料を読めませんでした。ページには反映していません。もう一度お試しください。",
  references_too_large: "別ページの参照量が CLI の上限を超えています。対象のページを絞るか、サーバー AI に切り替えてください。",
  login_waiting: "CLI のログインを待っています。ログインが終わってから、もう一度お試しください。ページには反映していません。",
} as const;

export type MacAiErrorCode = keyof typeof MAC_AI_ERROR_TEXT;

export class MacAiError extends Error {
  override readonly name = "MacAiError";
  constructor(readonly code: MacAiErrorCode) {
    super(`mac ai chat failed: ${code}`);
  }
}

const PROVIDER_OF: Readonly<Record<ShellAiEngineName, keyof typeof MODEL_OPTIONS>> = {
  "cli:claude-code": "claude",
  "cli:codex": "gpt",
  "cli:antigravity": "gemini",
};

const SAFE_MODEL = /^(?!-)[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/;

/**
 * Claude Code が最新のモデルに解決する別名。Claude Code は一覧を返さないので控えを使うが、控えの先頭は版つきの古い ID
 * （claude-sonnet-4-6）なので、別名を先に並べて既定（一覧の先頭）を最新の Sonnet にする。2026-11-05 の Claude Code 2.1.292 で
 * sonnet → claude-sonnet-5-5・opus → claude-opus-5-5・fable → claude-fable-5-1 に解決した。控えに無い別名は出さない。
 */
const CLAUDE_LATEST_ALIASES: readonly string[] = ["sonnet", "opus", "fable", "haiku"];

/** CLI が一覧を返せないときだけ、docs-core にある同じ CLI の控えを使う（CLI の一覧は新しい順のまま）。 */
export function macEngineModels(engine: ShellAiEngine): string[] {
  const provider = PROVIDER_OF[engine.engine];
  if (!provider || !Array.isArray(engine.models)) return [];
  const fallback = MODEL_OPTIONS[provider].map((option) => option.id);
  const latestFirst = provider === "claude" ? [...CLAUDE_LATEST_ALIASES.filter((alias) => fallback.includes(alias)), ...fallback] : fallback;
  const source = engine.models.length > 0 ? engine.models : latestFirst;
  return [...new Set(source.filter((model) => SAFE_MODEL.test(model)))];
}

export function macEngineStatus(engine: ShellAiEngine): string {
  if (!engine.installed) return "未導入";
  if (!engine.authenticated) return engine.reason === "auth_required" ? "ログインが必要" : "ログイン状態を確認できません";
  return macEngineModels(engine).length > 0 ? "利用できます" : "モデルを選べません";
}

export function macEngineReady(engine: ShellAiEngine): boolean {
  return engine.installed && engine.authenticated && macEngineModels(engine).length > 0;
}

/** 別ページを読む依頼のときだけ、画面が本人のページを読み取り専用の一時参照へ集める。 */
export function wantsMacPageReferences(instruction: string): boolean {
  const text = instruction.toLowerCase();
  const target = /(?:ページ|文書|資料|ドキュメント|page|document|folder)/iu.test(text);
  if (!target) return false;
  const currentOnly = /(?:この|今の|開いている|this|current).{0,8}(?:ページ|page)/iu.test(text);
  const scoped = /(?:(?:ほか|他|別|違う)(?:の)?(?:ページ|文書|資料|ドキュメント)|(?:全|すべての|全ての|全部の|これまでの|今までの|過去の|以前の|前の)(?:ページ|文書|資料|ドキュメント)|(?:前回|以前|過去)の(?:会議|打合せ|インタビュー)?(?:記録|議事録|文書|資料)|(?:other|another|previous|past)\s+(?:pages?|documents?)|all\s+(?:my\s+)?(?:pages?|documents?)|フォルダ|フォルダー|folder)/iu.test(text);
  const readIntent = /(?:読|見|参照|参考|確認|目を通|要約|まとめ|read|look|review|summar)/iu.test(text);
  const searchIntent = /(?:探|検索|一覧|比べ|比較|調べ|search|find|list|compare)/iu.test(text);
  if (currentOnly && !scoped) return false;
  return (scoped && (readIntent || searchIntent)) || (searchIntent && !currentOnly);
}

/** 明示したページ名・フォルダ名（引用符で囲まれた範囲）を、サーバー側の参照範囲に渡す。 */
export function macPageReferenceTarget(instruction: string): { query: string; folder: boolean } | null {
  const quoted = /(?:「([^」]{1,100})」|『([^』]{1,100})』|["“]([^"”]{1,100})["”])/u.exec(instruction);
  if (!quoted) return null;
  const query = (quoted[1] ?? quoted[2] ?? quoted[3] ?? "").trim();
  if (!query) return null;
  const before = instruction.slice(Math.max(0, quoted.index - 40), quoted.index).toLowerCase();
  const after = instruction.slice(quoted.index + quoted[0].length, quoted.index + quoted[0].length + 20).toLowerCase();
  return { query, folder: /(?:フォルダ|フォルダー|folder)/u.test(`${before} ${after}`) };
}

/**
 * ターミナルで打つログインのコマンド（画面に出してコピーしてもらう）。殻はこの文字列を受け取らない
 * （`aiLogin` は engine 名だけを渡し、殻が crate の決まった引数で同じログインを始める）。
 */
export const MAC_LOGIN_COMMAND: Readonly<Partial<Record<ShellAiEngineName, string>>> = {
  "cli:claude-code": "claude auth login",
  "cli:antigravity": "agy",
};

/** 実行先の行に出すログインの欄。"update" は古い殻の Codex CLI。 */
export type MacEngineLogin = "button" | "terminal" | "update";

/**
 * ログインが必要な CLI の行に出す欄（入っていて、ログインの確認で「ログインが必要」と分かったときだけ）。
 * Claude Code は、殻が画面からのログインを持つ（`features.cliLogin`）なら "button"、旧版の殻なら "terminal"。
 * Codex CLI はアプリ専用の `CODEX_HOME` を使う。画面からログインできない旧版の殻では、ターミナルの `codex login` へ誘導しない。
 * Antigravity CLI は画面から始められないので、いつも "terminal"。
 */
export function macEngineLogin(engine: ShellAiEngine, canLogin: boolean): MacEngineLogin | null {
  if (!engine.installed || engine.authenticated || engine.reason !== "auth_required") return null;
  if (!Object.hasOwn(MAC_ENGINE_LABELS, engine.engine)) return null;
  if (engine.engine === "cli:codex") return canLogin ? "button" : "update";
  if (engine.engine === "cli:antigravity") return "terminal";
  return canLogin ? "button" : "terminal";
}

/** ログインの欄の文言。 */
export const MAC_LOGIN_TEXT = {
  button: "ブラウザでログイン",
  cancel: "やめる",
  codexHomeUpdate: "この Mac アプリは Codex のログイン先をアプリ専用にしているため、ターミナルでログインしても反映されません。NIHO editor の Mac アプリを更新してから、ここでログインしてください。",
  terminal: "ターミナルで次のコマンドを実行してログインしてください。",
  terminalGoogle: "ターミナルで次のコマンドを実行し、Google のアカウントでログインしてください。",
  copy: "コマンドをコピー",
  copied: "コピーしました",
  copyFailed: "コピーできませんでした。コマンドを選んでコピーしてください。",
  returnHint: "ログインが終わったら、この画面に戻ると自動で読み直します。",
  cancelled: "ログインをやめました。",
  busy: "CLI の作業やほかのログインが終わってから、もう一度お試しください。",
  failed: "ログインを確認できませんでした。ブラウザでログインを終えてから、もう一度お試しください。",
} as const;

const MAC_LOGIN_WAITING: Readonly<Record<ShellAiEngineName, string>> = {
  "cli:claude-code": "ブラウザで Claude にログインしてください。終わると自動でここに戻ります。",
  "cli:codex": "ブラウザで ChatGPT にログインしてください。終わると自動でここに戻ります。",
  "cli:antigravity": "ブラウザでログインしてください。終わると自動でここに戻ります。",
};

/** ログインを待っている間の文（ブラウザで何をすればよいか）。 */
export function macLoginWaitingText(engine: ShellAiEngineName): string {
  return MAC_LOGIN_WAITING[engine];
}

/** ターミナルの案内の文（コマンドの上に出す）。 */
export function macLoginTerminalText(engine: ShellAiEngineName): string {
  return engine === "cli:antigravity" ? MAC_LOGIN_TEXT.terminalGoogle : MAC_LOGIN_TEXT.terminal;
}

export function macLoginSuccessText(engine: ShellAiEngineName): string {
  return `${MAC_ENGINE_LABELS[engine]} にログインしました。`;
}

/** `aiLogin` の失敗の分け方（画面の文を選ぶ）。 */
export type MacLoginFailure = "cancelled" | "timeout" | "busy" | "failed";

/** 殻の失敗の code から分ける（message は使わない）。知らない失敗・CLI が見つからないは "failed"。 */
export function macLoginFailure(error: unknown): MacLoginFailure {
  if (!isShellError(error)) return "failed";
  switch (error.code) {
    case "shell_ai_login_cancelled": return "cancelled";
    case "shell_ai_login_timeout": return "timeout";
    case "shell_ai_login_busy": return "busy";
    default: return "failed";
  }
}

export function macLoginFailureText(engine: ShellAiEngineName, failure: MacLoginFailure): string {
  switch (failure) {
    case "cancelled": return MAC_LOGIN_TEXT.cancelled;
    case "timeout": {
      if (engine === "cli:codex") return "ログインを確認できないまま時間が過ぎました。ブラウザでログインを終えてから、CLI の状態を読み直してください。";
      const command = MAC_LOGIN_COMMAND[engine];
      return command
        ? `ログインを確認できないまま時間が過ぎました。ブラウザでのログインが終わらないときは、ターミナルで「${command}」を実行してください。`
        : MAC_LOGIN_TEXT.failed;
    }
    case "busy": return MAC_LOGIN_TEXT.busy;
    case "failed": return MAC_LOGIN_TEXT.failed;
  }
}

/**
 * CLI の Error の理由（アプリの契約の `ReasonCode`＝`apps/docs/src-tauri/src/contract.rs`）から、画面の決まった文を選ぶ。
 * crate の名前ではない（crate の `TimedOut` は `local_ai::app_reason` が `Timeout` に変えて渡す）。CLI の message はそのまま
 * 出さない（CLI の出力の断片を含みうるので）。知らない理由は「終えられませんでした」。
 */
const ERROR_OF_REASON: Readonly<Record<string, MacAiErrorCode>> = {
  CliLoginRequired: "auth",
  NotConfigured: "blocked",
  // CLI の版が変わり、知らない名前の道具が来た（agy 1.6 で read_file などに変わったときのように）。CLI を更新しても直らないので「更新して」と言わない
  CliVersionMismatch: "cli_version",
  UsageLimitReached: "usage_limit",
  ModelNotFound: "model",
  Timeout: "timed_out",
  SessionNotFound: "session",
};

export function macErrorOfReason(reason: unknown): MacAiErrorCode {
  return typeof reason === "string" && Object.hasOwn(ERROR_OF_REASON, reason) ? ERROR_OF_REASON[reason]! : "failed";
}

/** この CLI・モデルで選べる思考量（docs-core の決まり。CLI が思考量を受けないときは選べるものが無い）。 */
export function macEffortRule(engine: ShellAiEngine, model: string): EffortRule {
  if (!engine.effort) return { efforts: [], fixed: null };
  return effortRule(PROVIDER_OF[engine.engine], model);
}

/**
 * 実際に CLI へ渡す思考量。null は「既定」（`effort` を送らず、CLI の設定のまま）。
 * 思考量がモデル名で決まる（`gemini-3.8-flash-high` など）ときも送らない。モデルに無い段階は、それより低い段階に寄せる。
 */
export function macEffortFor(engine: ShellAiEngine, model: string, wanted: Effort | null): Effort | null {
  if (wanted === null) return null;
  const rule = macEffortRule(engine, model);
  if (rule.fixed !== null || rule.efforts.length === 0) return null;
  return rule.efforts.includes(wanted) ? wanted : fitEffort(PROVIDER_OF[engine.engine], model, wanted);
}

function errorFromShell(error: unknown): MacAiError {
  if (isShellError(error)) {
    if (error.code === "shell_ai_too_large") return new MacAiError("too_large");
    if (error.code === "shell_ai_busy") return new MacAiError("busy");
    if (error.code === "shell_ai_engine_unsupported") return new MacAiError("unavailable");
  }
  return new MacAiError("failed");
}

/** CLI の Web の道具の名前 → サーバー経路の作業の行と同じ名前（画面の文言は AiBox の AI_TOOL_TEXT / AI_WORK_TEXT）。 */
const WEB_TOOLS: Readonly<Record<string, string>> = { WebSearch: "web_search", WebFetch: "web_fetch" };

/** 知らせの文（Rust から来た `message` は使わず、コードごとに画面側で決めた文だけを出す）。 */
const NOTICE_TEXT: Readonly<Record<string, string>> = {
  webSearchOff: "検索は切っています",
  webSearchUnsupported: "この CLI の版では検索できません",
};

/** 自分のキーだけを引く（CLI 由来の文字列が `constructor` などの継承されたプロパティに当たらないように）。 */
function own<T>(table: Readonly<Record<string, T>>, key: unknown): T | undefined {
  return typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** ページを読む道具の `summary`（ホスト名だけが来る）。ホスト名の形のときだけ作業の行に出す。 */
function hostOf(summary: unknown): string | null {
  return typeof summary === "string" && /^[A-Za-z0-9.-]{1,60}$/.test(summary) ? summary : null;
}

function progressText(event: ShellAiEvent): string | null {
  switch (event.type) {
    case "ThinkingDelta": return "CLI が考えています…";
    case "TextDelta": return "CLI が返答を作っています…";
    case "ToolUse": return own(WEB_TOOLS, event.name) ? "CLI が Web を調べています…" : "CLI がページを確認・編集しています…";
    case "ToolResult": return event.ok ? "CLI がページを確認しました…" : "CLI がページの操作を確認しています…";
    default: return null;
  }
}

/** CLI の出来事を、サーバー経路の SSE と同じ形にする（画面の書きかけの発言に流す）。 */
export function macChatEvent(event: ShellAiEvent): AiChatEvent | null {
  switch (event.type) {
    case "TextDelta": return typeof event.text === "string" && event.text ? { type: "text", text: event.text, kind: "text" } : null;
    case "ThinkingDelta": return typeof event.text === "string" && event.text ? { type: "text", text: event.text, kind: "thinking" } : null;
    case "ToolUse": {
      const web = own(WEB_TOOLS, event.name);
      const host = web === "web_fetch" ? hostOf(event.summary) : null;
      return { type: "tool", tool: web ?? event.name, page: null, ok: null, phase: "start", ...(host ? { detail: `${host} を読んでいます` } : {}) };
    }
    case "ToolResult": return { type: "tool", tool: own(WEB_TOOLS, event.name) ?? event.name, page: null, ok: event.ok === true, phase: "end" };
    // 検索を切った・この版では検索できない。サーバー経路の「検索は切っています」と同じ、作業の行の 1 句
    case "Notice": {
      const detail = own(NOTICE_TEXT, event.code);
      return detail ? { type: "tool", tool: "web_search", page: null, ok: null, phase: "end", detail } : null;
    }
    default: return null;
  }
}

export type MacAiTurnOutput = {
  reply: string;
  sessionId: string | null;
  writes: { pageId: string; markdown: string }[];
};

/**
 * 選択範囲があるときに指示へ足す文（#280）。範囲の外が変わった書き戻しは、サーバーが断る（chat-api の `keepsOutsideEdges`）ので、
 * その理由を CLI に先に伝える。
 */
function selectionInstruction(label: string | undefined): string {
  return `選択範囲${label ? `（本文の${label}）` : ""}だけを直してください。範囲の外は 1 字も変えないでください（変えると書き戻しが断られます）。選択範囲の文は context/selection.md にあります。`;
}

/**
 * 本文に画像・録音の行（`niho-asset:`）があるときに指示へ添える注意（#281）。書き戻しはサーバーが検査し、行が欠ければ保存しない。
 */
export const MAC_PARTS_NOTE = "本文の `niho-asset:` の行は画像・録音です（中身は見えません）。消さず、作らず、前後を空行で区切った 1 行のまま残してください。動かしてよいのは行の位置と、画像の代替文・キャプションだけです。1 つでも欠けると保存されません。録音と文字起こしは書き換えられません。";

function instructionOf(input: { instruction: string; selection: string | null; selectionLabel?: string; page: { markdown: string } }): string {
  const base = input.selection === null ? input.instruction : `${input.instruction}\n\n${selectionInstruction(input.selectionLabel)}`;
  return input.page.markdown.includes("](niho-asset:") ? `${base}\n\n${MAC_PARTS_NOTE}` : base;
}

/** native の一時置き場でだけ動く。確定前の結果はサーバーへ送らない。 */
export async function runMacAiTurn(input: {
  shell: ShellBridge;
  engine: ShellAiEngineName;
  model: string;
  page: { pageId: string; title: string; markdown: string };
  selection: string | null;
  /** 選んだ範囲の言い方（「第 2〜3 段落」）。CLI への指示に添える。 */
  selectionLabel?: string;
  /** 読むだけの文脈（`context/<name>.md`。あなたについて・この録音について・文書ガイド・固有名詞）。サーバー経路が指示に入れるものと同じ。 */
  context?: readonly { name: string; title: string; markdown: string }[];
  /** Web の検索を許すか（設定の「Web を検索する」）。省くと許す。false なら CLI に検索の道具を渡さない。 */
  webSearch?: boolean;
  instruction: string;
  conversationId: string | null;
  resumeSession: string | null;
  /** 思考量。null は既定（送らない）。 */
  effort?: ShellAiEffort | null;
  signal: AbortSignal;
  onProgress?: (text: string) => void;
  /** 途中の文・道具（サーバー経路の `streamAiChat` と同じ形）。 */
  onEvent?: (event: AiChatEvent) => void;
}): Promise<MacAiTurnOutput> {
  if (input.signal.aborted) throw new MacAiError("aborted");
  if (new TextEncoder().encode(input.page.markdown).byteLength > 8 * 1024 * 1024 ||
      (input.selection !== null && new TextEncoder().encode(input.selection).byteLength > 64 * 1024)) {
    throw new MacAiError("too_large");
  }
  // 文脈のファイル（選択範囲は別名 `selection`。文脈の名前と重ならない）
  const files = [...(input.context ?? []), ...(input.selection === null ? [] : [{ name: "selection", title: "選択範囲", markdown: input.selection }])];
  const turnId = crypto.randomUUID();
  let retryStopOnEvent = false;
  const stop = () => {
    void input.shell.aiStop(turnId).then((stopped) => { retryStopOnEvent = !stopped; }).catch(() => { retryStopOnEvent = true; });
  };
  input.signal.addEventListener("abort", stop, { once: true });
  let lastSeq = -1;
  let turn: ShellAiTurn;
  try {
    turn = await input.shell.aiTurn(turnId, {
      engine: input.engine,
      model: input.model,
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.resumeSession ? { resumeSession: input.resumeSession } : {}),
      instruction: instructionOf(input),
      page: input.page,
      ...(files.length === 0 ? {} : { context: files }),
      ...(input.webSearch === false ? { webSearch: false } : {}),
    }, (envelope) => {
      if (!envelope || envelope.turnId !== turnId || !Number.isSafeInteger(envelope.seq) || envelope.seq <= lastSeq) return;
      lastSeq = envelope.seq;
      if (input.signal.aborted) {
        if (retryStopOnEvent) stop();
        return;
      }
      const message = progressText(envelope.event);
      if (message) input.onProgress?.(message);
      const event = macChatEvent(envelope.event);
      if (event) input.onEvent?.(event);
    });
  } catch (error) {
    throw input.signal.aborted ? new MacAiError("aborted") : errorFromShell(error);
  } finally {
    input.signal.removeEventListener("abort", stop);
  }
  if (input.signal.aborted) throw new MacAiError("aborted");
  if (!turn || typeof turn !== "object" || !turn.finalEvent || typeof turn.finalEvent !== "object") throw new MacAiError("invalid_result");
  if (turn.finalEvent.type === "Error") throw new MacAiError(macErrorOfReason(turn.finalEvent.reason_code));
  if (turn.finalEvent.type !== "Done" || typeof turn.finalEvent.text !== "string" ||
      (turn.finalEvent.session_id !== null && typeof turn.finalEvent.session_id !== "string")) throw new MacAiError("invalid_result");
  if (turn.finalEvent.stop_reason !== "EndTurn") throw new MacAiError(turn.finalEvent.stop_reason === "Stopped" ? "aborted" : turn.finalEvent.stop_reason === "MaxTokens" ? "incomplete" : "invalid_result");
  if (typeof turn.pageRemoved !== "boolean") throw new MacAiError("invalid_result");
  if (turn.pageRemoved) throw new MacAiError("page_removed");
  if (!Number.isSafeInteger(turn.extraFiles) || turn.extraFiles !== 0) throw new MacAiError("extra_files");
  if (turn.page !== null && (!turn.page || turn.page.pageId !== input.page.pageId || typeof turn.page.markdown !== "string")) {
    throw new MacAiError("invalid_result");
  }
  return {
    reply: turn.finalEvent.text,
    sessionId: turn.finalEvent.session_id,
    writes: turn.page ? [{ pageId: turn.page.pageId, markdown: turn.page.markdown }] : [],
  };
}
