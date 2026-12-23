import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EditorStore, createTranscriptTab, ensureRecordingFolder, type Block } from "@niho/editor-store";
import { applyMigrations } from "@niho/editor-store/migrate";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthProvider } from "../auth/types";
import { createFixedWindowLimiter } from "../public-api/rate-limit";
import {
  approveCliLoginRoute,
  claimCliLoginRoute,
  deleteCliConnectionRoute,
  disconnectCliConnectionRoute,
  listCliConnectionsRoute,
  readCliConnectionRoute,
  runCliTool,
  type CliApiDeps,
} from "./cli-api";

/**
 * CLI の API の受入（#361。docs/architecture/editor-cli.md §2・§4・§5）を、実 PostgreSQL と本物の store で通す。
 * `TEST_DATABASE_URL` が無ければ skip。値はすべて合成（鍵は実行時にサービスが作る）。
 */
const databaseUrl = process.env.TEST_DATABASE_URL;

const ORIGIN = "http://editor.test";
const OWNER = "synthetic-cli-user-a";
const OTHER = "synthetic-cli-user-b";
type Mode = "niho" | "google" | "stub";
type Reply = { ok: true; result: Record<string, any> } | { ok: false; code: string; message: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

const notUsed = async (): Promise<Response> => {
  throw new Error("the CLI API never calls the login routes");
};
const authAs = (userId: string, mode: Mode = "stub"): AuthProvider => ({ mode, getSession: async () => ({ userId, mode }), beginLogin: notUsed, completeLogin: notUsed, logout: notUsed });
const p = (text: string): Block => ({ type: "paragraph", content: [{ type: "text", text }] });

function request(method: string, path: string, options: { body?: unknown; key?: string } = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: {
      host: "editor.test",
      ...(options.key === undefined ? { origin: ORIGIN } : { authorization: `Bearer ${options.key}` }),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

describe.skipIf(databaseUrl === undefined)("CLI の API を PostgreSQL で通す", () => {
  const schema = `editor_cli_pg_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool;
  let store: EditorStore;
  let key = "";
  const limiter = createFixedWindowLimiter({ limit: 100_000, windowMs: 60_000 });
  const depsFor = (userId = OWNER, mode: Mode = "stub"): CliApiDeps => ({ auth: () => authAs(userId, mode), db: () => ({ store, pool }), limiter: () => limiter, env: {} });

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, max: 8, options: `-c search_path=${schema}` });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    const client = await pool.connect();
    try {
      await applyMigrations(client);
    } finally {
      client.release();
    }
    store = new EditorStore(pool);
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE pages, cli_login_grants, cli_connections CASCADE");
    key = await connect();
  });

  const claim = (verifier: string, label = "合成の Mac") => claimCliLoginRoute(request("POST", "/api/cli/login/claim", { body: { verifier, label } }), depsFor());
  async function connect(userId = OWNER, mode: Mode = "stub"): Promise<string> {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    expect((await approveCliLoginRoute(request("POST", "/api/cli/login/approve", { body: { challenge } }), depsFor(userId, mode))).status).toBe(204);
    const response = await claim(verifier);
    expect(response.status).toBe(200);
    return ((await response.json()) as { token: string }).token;
  }

  async function call(tool: string, input: unknown = {}, withKey = key): Promise<Reply> {
    const response = await runCliTool(request("POST", "/api/cli/tools", { body: { tool, input }, key: withKey }), depsFor());
    expect(response.status, tool).toBe(200);
    return (await response.json()) as Reply;
  }
  async function ok(tool: string, input: unknown = {}, withKey = key) {
    const reply = await call(tool, input, withKey);
    if (!reply.ok) throw new Error(`${tool}: ${reply.code} ${reply.message}`);
    return reply.result;
  }
  async function refused(tool: string, input: unknown = {}) {
    const reply = await call(tool, input);
    if (reply.ok) throw new Error(`${tool} should have been refused`);
    return reply;
  }
  const versions = async (pageId: string) => (await store.listVersions(OWNER, pageId))!;

  describe("ログインと接続", () => {
    it("waits with 202 until approved, then returns the key exactly once", async () => {
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const before = await claim(verifier);
      expect([before.status, await before.json()]).toEqual([202, { status: "pending" }]);
      expect((await approveCliLoginRoute(request("POST", "/api/cli/login/approve", { body: { challenge } }), depsFor())).status).toBe(204);
      const first = await claim(verifier);
      expect(first.status).toBe(200);
      const body = (await first.json()) as { token: string; expiresAt: string };
      expect(Object.keys(body).sort()).toEqual(["expiresAt", "token"]);
      const second = await claim(verifier);
      expect([second.status, await second.json()]).toEqual([202, { status: "pending" }]);

      const connection = await readCliConnectionRoute(request("GET", "/api/cli/connection", { key: body.token }), depsFor());
      expect(connection.status).toBe(200);
      expect(await connection.json()).toMatchObject({ label: "合成の Mac" });
    });

    it("answers 401 to a key of another login mode, a revoked key, and an expired key", async () => {
      const status = async (withKey: string, mode: Mode = "stub") => (await runCliTool(request("POST", "/api/cli/tools", { body: { tool: "folders", input: {} }, key: withKey }), depsFor(OWNER, mode))).status;
      expect(await status(key)).toBe(200);
      expect(await status(key, "niho")).toBe(401);
      expect(await status(key, "google")).toBe(401);

      const loggedOut = await connect();
      expect((await deleteCliConnectionRoute(request("DELETE", "/api/cli/connection", { key: loggedOut }), depsFor())).status).toBe(204);
      expect(await status(loggedOut)).toBe(401);
      expect((await deleteCliConnectionRoute(request("DELETE", "/api/cli/connection", { key: loggedOut }), depsFor())).status).toBe(401);

      await pool.query("UPDATE cli_connections SET created_at = clock_timestamp() - interval '200 days', expires_at = clock_timestamp() - interval '1 second'");
      expect(await status(key)).toBe(401);
    });

    it("lists the person's own connections and disconnects one from the settings", async () => {
      const theirs = await connect(OTHER);
      const list = async (userId: string) => ((await (await listCliConnectionsRoute(request("GET", "/api/cli/connections"), depsFor(userId))).json()) as { connections: { id: string; label: string }[] }).connections;
      const mine = await list(OWNER);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ label: "合成の Mac", lastUsedAt: null });
      const cut = (id: string, userId = OWNER) => disconnectCliConnectionRoute(request("DELETE", `/api/cli/connections/${id}`), id, depsFor(userId));
      const foreign = await cut((await list(OTHER))[0]!.id);
      const missing = await cut(randomUUID());
      const malformed = await cut("x");
      expect([foreign.status, missing.status, malformed.status]).toEqual([404, 404, 404]);
      expect(await foreign.text()).toBe(await missing.text());
      expect((await cut(mine[0]!.id)).status).toBe(204);
      expect(await list(OWNER)).toEqual([]);
      expect((await runCliTool(request("POST", "/api/cli/tools", { body: { tool: "folders", input: {} }, key }), depsFor())).status).toBe(401);
      expect((await call("folders", {}, theirs)).ok).toBe(true);
    });

    it("tells the person when they already have 20 connections", async () => {
      for (let count = 1; count < 20; count++) await connect();
      const challenge = createHash("sha256").update(randomUUID()).digest("base64url");
      const response = await approveCliLoginRoute(request("POST", "/api/cli/login/approve", { body: { challenge } }), depsFor());
      expect([response.status, await response.json()]).toEqual([409, { error: "connection_limit" }]);
    });
  });

  describe("読む・作る", () => {
    it("creates a page from Markdown with AI marks and returns its URL", async () => {
      const created = await ok("create", { title: "  明日やること\n", markdown: "# 合成の見出し\n\n- 合成の一つ目\n- 合成の二つ目\n\n合成の段落\n\n- [ ] 合成の用事" });
      expect(created).toEqual({ id: expect.any(String), title: "明日やること", revision: 1, url: `${ORIGIN}/p/${created.id}` });
      const page = (await store.getPage(OWNER, created.id))!;
      expect([page.kind, page.parent]).toEqual(["note", null]);
      // 見出しの段階は 2・3 にそろえ、書いた語の全てに AI の印が付く（画面の AI チャットと同じ）
      expect(page.blocks.map((block) => block.type)).toEqual(["heading", "bulletList", "paragraph", "taskList"]);
      expect(page.blocks[0]).toMatchObject({ attrs: { level: 2 } });
      const texts = JSON.stringify(page.blocks).match(/"type":"text"/g)!.length;
      expect(JSON.stringify(page.blocks).match(/"type":"ai"/g)).toHaveLength(texts);
      const read = await ok("read", { page_id: created.id });
      expect(read).toMatchObject({ id: created.id, title: "明日やること", kind: "note", revision: 1, url: created.url, from: 1 });
      expect(read.markdown).toContain("- 合成の一つ目\n- 合成の二つ目");
      expect(read).not.toHaveProperty("transcript");
    });

    it("creates inside a folder, allows an empty body, and refuses bad input", async () => {
      const folder = (await store.createPage(OWNER, { kind: "folder", title: "合成のフォルダ" }))!;
      const theirs = (await store.createPage(OTHER, { kind: "folder", title: "他人のフォルダ" }))!;
      const created = await ok("create", { title: "合成", markdown: "", folder_id: folder.id });
      expect((await store.getPage(OWNER, created.id))!.parent).toBe(folder.id);
      for (const folderId of [theirs.id, randomUUID(), created.id, "x"]) expect((await refused("create", { title: "合成", markdown: "本文", folder_id: folderId })).code).toBe("not_found");
      for (const input of [{ markdown: "本文" }, { title: " ", markdown: "本文" }, { title: "あ".repeat(501), markdown: "本文" }, { title: "合成" }, { title: "合成", markdown: "a\u0000b" }, { title: "合成", markdown: "本文", owner: OTHER }]) {
        expect((await refused("create", input)).code, JSON.stringify(input).slice(0, 60)).toBe("bad_input");
      }
      expect(await ok("folders")).toEqual({ folders: [{ id: folder.id, title: "合成のフォルダ", pages: 1 }] });
      const inFolder = await ok("pages", { folder_id: folder.id });
      expect(inFolder).toMatchObject({ total: 1, next_offset: null });
      expect(inFolder.pages[0]).toEqual({ id: created.id, title: "合成", tab: null, kind: "note", folder: "合成のフォルダ", updated_at: expect.any(String), chars: 0, transcript: false, url: `${ORIGIN}/p/${created.id}` });
    });

    it("lists and searches only the person's own pages", async () => {
      const mine = await ok("create", { title: "合成の旅", markdown: "合成の海辺を歩く" });
      await store.createPage(OTHER, { title: "他人の旅", blocks: [p("合成の海辺")] });
      const all = await ok("pages");
      expect(all.pages.map((page: { id: string }) => page.id)).toEqual([mine.id]);
      const found = await ok("search", { query: "海辺" });
      expect(found.pages).toHaveLength(1);
      expect(found.pages[0]).toMatchObject({ id: mine.id, title: "合成の旅", url: mine.url });
      expect(found.pages[0].snippet).toContain("海辺");
      for (const input of [{}, { query: " " }, { query: "あ".repeat(101) }, { query: "海", limit: 0 }, { query: "海", limit: 51 }]) expect((await refused("search", input)).code).toBe("bad_input");
      for (const input of [{ offset: -1 }, { offset: 1.5 }, { folder_id: 1 }]) expect((await refused("pages", input)).code).toBe("bad_input");
    });

    it("answers the same not_found to read and edit for another person's page, a trashed page, a folder, and an unknown id", async () => {
      const foreign = (await store.createPage(OTHER, { title: "他人の秘密", blocks: [p("他人の本文")] }))!;
      const trashed = (await store.createPage(OWNER, { title: "捨てたページ", blocks: [p("捨てた本文")] }))!;
      await store.deletePage(OWNER, trashed.id);
      const folder = (await store.createPage(OWNER, { kind: "folder", title: "合成のフォルダ" }))!;
      const replies = [];
      for (const pageId of [foreign.id, trashed.id, folder.id, randomUUID(), "not-a-uuid"]) {
        replies.push(await refused("read", { page_id: pageId }));
        replies.push(await refused("edit", { page_id: pageId, find: "本文", replace: "変えた", base_revision: 1 }));
        replies.push(await refused("write", { page_id: pageId, markdown: "変えた", base_revision: 1 }));
        replies.push(await refused("rename", { page_id: pageId, title: "変えた" }));
      }
      expect(new Set(replies.map((reply) => JSON.stringify(reply))).size).toBe(1);
      expect(replies[0]!.code).toBe("not_found");
      expect((await store.getPage(OTHER, foreign.id))!.revision).toBe(1);
    });

    it("reads a range that can be used as the find of an edit, and a page through its container id", async () => {
      const page = (await store.createPage(OWNER, { title: "合成", blocks: [p("一つ目 *記号*"), p("二つ目 [括弧]"), p("三つ目")] }))!;
      const whole = await ok("read", { page_id: page.id });
      expect(whole).toMatchObject({ total: 3, from: 1, to: 3, revision: 1 });
      const range = await ok("read", { page_id: page.page, from: 1, to: 2 });
      expect(range).toMatchObject({ id: page.id, url: `${ORIGIN}/p/${page.id}`, total: 3, from: 1, to: 2 });
      expect(whole.markdown.startsWith(`${range.markdown}\n\n`)).toBe(true);
      const edited = await ok("edit", { page_id: page.page, find: range.markdown, replace: "まとめた段落", base_revision: 1 });
      expect(edited).toMatchObject({ id: page.id, revision: 2, title: "合成", url: `${ORIGIN}/p/${page.id}` });
      expect((await ok("read", { page_id: page.id })).markdown).toBe("まとめた段落\n\n三つ目");
      for (const input of [{ from: 0 }, { from: 3 }, { from: 2, to: 1 }, { to: 9 }, { from: "1" }]) expect((await refused("read", { page_id: page.id, ...input })).code, JSON.stringify(input)).toBe("bad_input");
    });

    it("adds the transcript to a transcript tab, read-only", async () => {
      const folder = (await store.createPage(OWNER, { kind: "folder", title: "合成の取材" }))!;
      const rec = (await store.createPage(OWNER, { kind: "rec", title: "合成の録音", parent: folder.id }))!;
      await pool.query("INSERT INTO page_recordings (page_id, owner, source, language) VALUES ($1, $2, 'audio', 'ja')", [rec.id, OWNER]);
      const client = await pool.connect();
      let tab = "";
      try {
        await client.query("BEGIN");
        tab = (await createTranscriptTab(client, OWNER, (await ensureRecordingFolder(client, OWNER, rec.id))!, { engine: "gemini", language: "ja" })).tab;
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      await pool.query("UPDATE page_transcripts SET segments = $2::jsonb WHERE page_id = $1", [tab, JSON.stringify([{ start: 0, end: 2, text: "合成の発言一", speaker: 1 }, { start: 2, end: 4, text: "合成の発言二", speaker: 1 }])]);
      const read = await ok("read", { page_id: tab, transcript_from: 2 });
      expect(read.transcript).toMatchObject({ total: 2, from: 2, to: 2 });
      expect(read.transcript.segments[0]).toMatchObject({ n: 2, text: "合成の発言二" });
      expect((await refused("read", { page_id: tab, transcript_from: 3 })).code).toBe("bad_input");
      expect((await refused("write", { page_id: tab, markdown: "書けない", base_revision: read.revision })).code).toBe("refused");
    });
  });

  describe("直す", () => {
    it("keeps one version for a run of edits, and starts a new one after someone else saves", async () => {
      const page = (await store.createPage(OWNER, { title: "合成", blocks: [p("はじめの本文")] }))!;
      let revision = 1;
      const edit = async (find: string, replace: string, withKey = key) => {
        const result = await ok("edit", { page_id: page.id, find, replace, base_revision: revision }, withKey);
        revision = result.revision;
      };
      await edit("はじめ", "一回目");
      await edit("一回目", "二回目");
      await edit("二回目", "三回目");
      const merged = await versions(page.id);
      expect(merged.map((version) => version.reason)).toEqual(["ai"]);
      expect((await store.getVersion(OWNER, page.id, merged[0]!.version))!.blocks).toEqual([p("はじめの本文")]);

      // あいだに人の保存が入ったら、その本文を版に残す
      const human = await store.savePage(OWNER, page.id, { blocks: [p("人が直した本文")] }, { baseRevision: revision });
      expect(human?.status).toBe("saved");
      revision += 1;
      const kept = (await versions(page.id)).length;
      await edit("人が直した", "四回目の");
      const after = await versions(page.id);
      expect(after.length).toBe(kept + 1);
      expect((await store.getVersion(OWNER, page.id, Math.max(...after.map((version) => version.version))))!.blocks).toEqual([p("人が直した本文")]);
    });

    it("does not merge across another page, another connection, a rename, or 30 minutes", async () => {
      const page = (await store.createPage(OWNER, { title: "合成", blocks: [p("本文0")] }))!;
      const another = (await store.createPage(OWNER, { title: "合成2", blocks: [p("本文")] }))!;
      let revision = 1;
      let step = 0;
      const edit = async (withKey = key) => {
        const result = await ok("edit", { page_id: page.id, find: `本文${step}`, replace: `本文${step + 1}`, base_revision: revision }, withKey);
        step += 1;
        revision = result.revision;
        return (await versions(page.id)).length;
      };
      expect(await edit()).toBe(1);
      expect(await edit()).toBe(1);
      await ok("write", { page_id: another.id, markdown: "別のページ", base_revision: 1 });
      expect(await edit(), "another page in between").toBe(2);
      expect(await edit(await connect()), "another connection").toBe(3);
      expect(await edit(), "back to the first connection").toBe(4);
      revision = (await ok("rename", { page_id: page.id, title: "合成の新しい題名" })).revision;
      expect(await edit(), "after a rename").toBe(5);
      await pool.query("UPDATE cli_connections SET last_write_at = last_write_at - interval '31 minutes'");
      expect(await edit(), "after 30 minutes").toBe(6);
      expect(await edit()).toBe(6);
    });

    it("keeps the created body as a version before the first edit", async () => {
      const created = await ok("create", { title: "合成", markdown: "作ったときの本文" });
      await ok("edit", { page_id: created.id, find: "作ったとき", replace: "直したあと", base_revision: 1 });
      expect(await versions(created.id)).toHaveLength(1);
    });

    it("answers conflict for an old revision without writing or adding a version", async () => {
      const page = (await store.createPage(OWNER, { title: "合成", blocks: [p("本文")] }))!;
      await ok("edit", { page_id: page.id, find: "本文", replace: "新しい本文", base_revision: 1 });
      for (const [tool, input] of [["edit", { find: "本文", replace: "上書き" }], ["write", { markdown: "上書き" }]] as const) {
        const reply = await refused(tool, { page_id: page.id, base_revision: 1, ...input });
        expect(reply.code).toBe("conflict");
        expect(reply.message).not.toMatch(/read_page|edit_page|base_revision/);
        expect(reply.message).not.toContain("新しい本文");
      }
      expect((await store.getPage(OWNER, page.id))!.revision).toBe(2);
      expect(await versions(page.id)).toHaveLength(1);
    });

    it("refuses an edit that would drop an image, unless its id is named", async () => {
      const asset = randomUUID();
      const page = (await store.createPage(OWNER, { title: "合成", blocks: [p("前"), { type: "image", attrs: { assetId: asset, alt: "合成の海" } }, p("後")] }))!;
      const read = await ok("read", { page_id: page.id });
      const line = `![合成の海](niho-asset:${asset})`;
      expect(read.markdown).toBe(`前\n\n${line}\n\n後`);
      for (const [tool, input] of [["edit", { find: line, replace: "画像の代わり" }], ["write", { markdown: "前\n\n後" }]] as const) {
        const reply = await refused(tool, { page_id: page.id, base_revision: 1, ...input });
        expect(reply.code).toBe("refused");
        expect(reply.message).not.toMatch(/remove_images|read_page|この会話/);
      }
      expect((await store.getPage(OWNER, page.id))!.revision).toBe(1);
      expect(await versions(page.id)).toHaveLength(0);
      const removed = await ok("write", { page_id: page.id, markdown: "前\n\n後", base_revision: 1, remove_images: [asset] });
      expect(removed.revision).toBe(2);
    });

    it("refuses a find that is missing or ambiguous, and malformed input before reading the page", async () => {
      const page = (await store.createPage(OWNER, { title: "合成", blocks: [p("同じ 同じ")] }))!;
      expect((await refused("edit", { page_id: page.id, find: "無い文字", replace: "x", base_revision: 1 })).code).toBe("refused");
      expect((await refused("edit", { page_id: page.id, find: "同じ", replace: "x", base_revision: 1 })).code).toBe("refused");
      for (const input of [{ find: "同じ", replace: "x" }, { find: "", replace: "x", base_revision: 1 }, { find: "同じ", base_revision: 1 }, { find: "同じ", replace: "x", base_revision: "1" }, { find: "同じ", replace: "x", base_revision: 1, remove_images: "all" }, { find: "同じ", replace: "x", base_revision: 1, force: true }]) {
        const reply = await refused("edit", { page_id: page.id, ...input });
        expect(reply.code, JSON.stringify(input)).toBe("bad_input");
      }
      expect((await refused("write", { page_id: page.id, base_revision: 1 })).code).toBe("bad_input");
    });

    it("renames without touching the body or adding a version", async () => {
      const page = (await store.createPage(OWNER, { title: "前の題名", blocks: [p("本文")] }))!;
      expect(await ok("rename", { page_id: page.id, title: "新しい題名" })).toEqual({ id: page.id, title: "新しい題名", previous_title: "前の題名", revision: 2, url: `${ORIGIN}/p/${page.id}` });
      const saved = (await store.getPage(OWNER, page.id))!;
      expect([saved.title, saved.blocks]).toEqual(["新しい題名", [p("本文")]]);
      expect(await versions(page.id)).toHaveLength(0);
      expect((await refused("rename", { page_id: page.id, title: "" })).code).toBe("bad_input");
    });

    it("refuses an unknown tool, a chat-only tool, and a malformed request", async () => {
      for (const tool of ["delete", "edit_page", "publish", "constructor", "__proto__"]) expect((await refused(tool)).code, tool).toBe("bad_input");
      for (const body of [{ input: {} }, { tool: "folders", input: [] }, { tool: "folders", input: {}, owner: OTHER }, []]) {
        expect((await runCliTool(request("POST", "/api/cli/tools", { body, key }), depsFor())).status, JSON.stringify(body)).toBe(400);
      }
      expect((await runCliTool(request("POST", "/api/cli/tools", { body: { tool: "create", input: { title: "合成", markdown: "あ".repeat(800_000) } }, key }), depsFor())).status).toBe(413);
    });
  });
});
