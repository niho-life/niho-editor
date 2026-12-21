import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool as PgPool } from "pg";
import {
  CONVERSATION_MESSAGE_LIMIT,
  MESSAGE_JSON_MAX_BYTES,
  appendChatTurn,
  appendTurn,
  chatContextOf,
  getChatChanges,
  getChatReadablePage,
  listChatFolders,
  listChatPages,
  listChatWorkspace,
  markChangesUndone,
  getAssistantMessage,
  getConversation,
  listConversations,
  recordAdoption,
  type AiTurnInput,
} from "../src/ai-conversations.ts";
import { applyMigrations } from "../src/migrate.ts";
import { EditorStore } from "../src/store.ts";

const databaseUrl = process.env.TEST_DATABASE_URL;

// 合成のユーザー ID・文だけを使う（実在の人・実際の会話を入れない）
const OWNER = "synthetic-chat-owner-a";
const OTHER = "synthetic-chat-owner-b";
/** 会話は利用者ごとなので、一覧を数えるテストはその test だけの owner で行う。 */
const alone = () => `synthetic-chat-owner-${randomUUID().slice(0, 8)}`;

const proposal = {
  label: "整える",
  baseRevision: 1,
  changes: [{ index: 0, before: "合成のまえ", after: "合成のあと", parts: [{ ins: "合成のあと" }] }],
  inserts: [],
  unchanged: 1,
};

function turn(pageId: string, extra: Partial<AiTurnInput> = {}): AiTurnInput {
  return {
    pageId,
    request: { text: "整える", preset: "tidy" },
    result: { text: "提案が 1 件あります", proposal },
    ...extra,
  };
}

async function withSchema(label: string): Promise<{ pool: PgPool; drop: () => Promise<void> }> {
  const { Pool } = await import("pg");
  const schema = `editor_store_${label}_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({ connectionString: databaseUrl, max: 8, options: `-c search_path=${schema}` });
  await pool.query(`CREATE SCHEMA "${schema}"`);
  return {
    pool,
    drop: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    },
  };
}

describe("AI conversations", { skip: databaseUrl ? false : "TEST_DATABASE_URL is not set" }, () => {
  let pool: PgPool;
  let drop: () => Promise<void>;
  let store: EditorStore;

  before(async () => {
    ({ pool, drop } = await withSchema("chat"));
    const client = await pool.connect();
    try {
      await applyMigrations(client);
    } finally {
      client.release();
    }
    store = new EditorStore(pool);
  });

  after(async () => {
    await drop();
  });

  const newPage = async (owner = OWNER, title = "合成のページ"): Promise<string> => {
    const page = await store.createPage(owner, { title, blocks: [{ type: "paragraph", content: [{ type: "text", text: "合成のまえ" }] }] });
    return page.id;
  };

  it("starts a conversation on the first turn and keeps the two messages in order, each with the page it was asked on", async () => {
    const pageId = await newPage();
    const first = await appendTurn(pool, OWNER, turn(pageId));
    assert.ok(first);
    assert.equal(first.request.role, "user");
    assert.equal(first.request.text, "整える");
    assert.equal(first.request.preset, "tidy");
    assert.equal(first.result.role, "assistant");
    assert.deepEqual(first.result.proposal, proposal);
    assert.equal(first.result.preset, null);
    assert.equal(first.request.seq, 1);
    assert.equal(first.result.seq, 2);
    assert.equal(first.conversation.messages, 2);
    assert.equal(first.conversation.lastText, "提案が 1 件あります");
    // 始めたページと、その turn で開いていたページ（題名つき）
    assert.equal(first.conversation.pageId, pageId);
    assert.deepEqual([first.request.pageId, first.request.pageTitle], [pageId, "合成のページ"]);
    assert.deepEqual([first.result.pageId, first.result.pageTitle], [pageId, "合成のページ"]);

    const second = await appendTurn(pool, OWNER, turn(pageId, { conversationId: first.conversation.id, request: { text: "もっと短く" } }));
    assert.ok(second);
    assert.equal(second.conversation.id, first.conversation.id);
    assert.equal(second.request.seq, 3);
    assert.equal(second.request.preset, null);
    assert.equal(second.conversation.messages, 4);

    const opened = await getConversation(pool, OWNER, pageId, first.conversation.id);
    assert.ok(opened);
    assert.deepEqual(
      opened.messages.map((message) => [message.seq, message.role, message.text]),
      [
        [1, "user", "整える"],
        [2, "assistant", "提案が 1 件あります"],
        [3, "user", "もっと短く"],
        [4, "assistant", "提案が 1 件あります"],
      ],
    );
  });

  it("belongs to the owner, not to a page: the conversation goes on from another page, and each turn remembers its page (#312)", async () => {
    const first = await newPage(OWNER, "文字起こし修正");
    const second = await newPage(OWNER, "記事本文");
    const started = await appendTurn(pool, OWNER, turn(first));
    assert.ok(started);
    const moved = await appendTurn(pool, OWNER, turn(second, { conversationId: started.conversation.id, request: { text: "記事にして" } }));
    assert.ok(moved);
    assert.equal(moved.conversation.id, started.conversation.id);
    // 始めたページはそのまま、発言にはそのときのページ
    assert.equal(moved.conversation.pageId, first);
    assert.deepEqual([moved.request.pageId, moved.request.pageTitle], [second, "記事本文"]);
    // どのページから読んでも同じ会話（本人のページなら）
    const fromSecond = await getConversation(pool, OWNER, second, started.conversation.id);
    assert.deepEqual(fromSecond?.messages.map((message) => message.pageTitle), ["文字起こし修正", "文字起こし修正", "記事本文", "記事本文"]);
    const fromFirst = await getConversation(pool, OWNER, first, started.conversation.id);
    assert.equal(fromFirst?.messages.length, 4);
  });

  it("answers only the owner's own conversations (another owner and a missing page are both null)", async () => {
    const pageId = await newPage();
    const mine = await appendTurn(pool, OWNER, turn(pageId));
    assert.ok(mine);

    // 他人のページには足せない・読めない（無いページと同じ null）
    assert.equal(await appendTurn(pool, OTHER, turn(pageId)), null);
    assert.equal(await appendTurn(pool, OWNER, turn(randomUUID())), null);
    assert.equal(await getConversation(pool, OTHER, pageId, mine.conversation.id), null);
    assert.equal(await listConversations(pool, OTHER, pageId), null);
    assert.equal(await listConversations(pool, OWNER, randomUUID()), null);
    assert.equal(await getAssistantMessage(pool, OTHER, pageId, mine.result.id), null);

    // 他人の会話の id を自分のページに持ち込んでも続けられない。自分の会話は自分のどのページからも読めるが、他人のページを開いては読めない
    const theirPage = await newPage(OTHER);
    const theirs = await appendTurn(pool, OTHER, turn(theirPage));
    assert.ok(theirs);
    assert.equal(await appendTurn(pool, OWNER, turn(pageId, { conversationId: theirs.conversation.id })), null);
    assert.equal(await getConversation(pool, OWNER, pageId, theirs.conversation.id), null);
    assert.equal(await getConversation(pool, OWNER, theirPage, mine.conversation.id), null);
  });

  it("lists the owner's conversations newest first, whatever page they were started on", async () => {
    const owner = alone();
    const pageA = await newPage(owner, "A");
    const pageB = await newPage(owner, "B");
    const first = await appendTurn(pool, owner, turn(pageA));
    const second = await appendTurn(pool, owner, turn(pageB));
    assert.ok(first && second);
    const list = await listConversations(pool, owner, pageA);
    assert.deepEqual(list?.map((item) => item.id), [second.conversation.id, first.conversation.id]);
    assert.equal(list?.[0]?.pageId, pageB);
    assert.equal(list?.[0]?.messages, 2);
    // 別のページを開いていても同じ一覧
    assert.deepEqual((await listConversations(pool, owner, pageB))?.map((item) => item.id), [second.conversation.id, first.conversation.id]);
  });

  it("lists each conversation with the page it was last talked on (lastPageId), besides the page it was started on (#344)", async () => {
    const owner = alone();
    const pageA = await newPage(owner, "A");
    const pageB = await newPage(owner, "B");
    const started = await appendTurn(pool, owner, turn(pageA));
    assert.ok(started);
    assert.equal(started.conversation.lastPageId, pageA);
    // B へ移って同じ会話を続けた: 始めたページは A のまま、最後に話したページは B
    const moved = await appendTurn(pool, owner, turn(pageB, { conversationId: started.conversation.id, request: { text: "続き" } }));
    assert.ok(moved);
    assert.deepEqual([moved.conversation.pageId, moved.conversation.lastPageId], [pageA, pageB]);
    const other = await appendTurn(pool, owner, turn(pageA));
    assert.ok(other);
    const list = await listConversations(pool, owner, pageA);
    assert.deepEqual(list?.map((item) => [item.id, item.pageId, item.lastPageId]), [
      [other.conversation.id, pageA, pageA],
      [started.conversation.id, pageA, pageB],
    ]);
    // 1 つの会話を読んでも同じ
    assert.equal((await getConversation(pool, owner, pageA, started.conversation.id))?.conversation.lastPageId, pageB);
    // 最後に話したページが消えたら null（始めたページの A は残る）
    assert.ok(await store.deletePage(owner, pageB));
    // 保持の日数を過ぎたことにする（上の「stays when the page … is purged」と同じずらし方）
    await pool.query(
      `UPDATE pages
          SET created_at = created_at - make_interval(days => 32),
              updated_at = updated_at - make_interval(days => 32),
              deleted_at = deleted_at - make_interval(days => 31)
        WHERE id = $1`,
      [pageB],
    );
    assert.ok((await store.purgeTrash()).pages >= 1);
    const after = (await listConversations(pool, owner, pageA))?.find((item) => item.id === started.conversation.id);
    assert.deepEqual([after?.pageId, after?.lastPageId], [pageA, null]);
  });

  it("writes the adoption on the proposal that was adopted, once", async () => {
    const pageId = await newPage();
    const added = await appendTurn(pool, OWNER, turn(pageId));
    assert.ok(added);
    const adopted = { changes: [{ index: 0, text: "合成のあと" }], inserts: [] };
    assert.equal(await recordAdoption(pool, OWNER, { pageId, messageId: added.result.id, version: 3, adopted }), true);

    const message = await getAssistantMessage(pool, OWNER, pageId, added.result.id);
    assert.deepEqual(message?.adopted, adopted);
    assert.equal(message?.version, 3);
    assert.ok(message?.adoptedAt);

    // 2 回目は書かない（採用は 1 度だけ）
    assert.equal(await recordAdoption(pool, OWNER, { pageId, messageId: added.result.id, version: 4, adopted }), false);
    assert.equal((await getAssistantMessage(pool, OWNER, pageId, added.result.id))?.version, 3);

    // 他人は書けない。人の発言にも書けない
    const other = await appendTurn(pool, OWNER, turn(pageId));
    assert.ok(other);
    assert.equal(await recordAdoption(pool, OTHER, { pageId, messageId: other.result.id, version: 1, adopted }), false);
    assert.equal(await recordAdoption(pool, OWNER, { pageId, messageId: other.request.id, version: 1, adopted }), false);
    assert.equal((await getAssistantMessage(pool, OWNER, pageId, other.result.id))?.adopted, null);
  });

  it("refuses text and JSON that are too big, before writing", async () => {
    const owner = alone();
    const pageId = await newPage(owner);
    await assert.rejects(() => appendTurn(pool, owner, turn(pageId, { request: { text: "" } })), TypeError);
    await assert.rejects(() => appendTurn(pool, owner, turn(pageId, { request: { text: "あ".repeat(4_001) } })), TypeError);
    await assert.rejects(() => appendTurn(pool, owner, turn(pageId, { request: { text: "a\u0000b" } })), TypeError);
    await assert.rejects(() => appendTurn(pool, owner, turn(pageId, { request: { text: "整える", preset: "not a preset" } })), TypeError);
    await assert.rejects(() => appendTurn(pool, owner, turn(pageId, { result: { text: "x", proposal: "not an object" } })), TypeError);
    const huge = { label: "x", big: "あ".repeat(MESSAGE_JSON_MAX_BYTES) };
    await assert.rejects(() => appendTurn(pool, owner, turn(pageId, { result: { text: "x", proposal: huge } })), TypeError);
    assert.deepEqual(await listConversations(pool, owner, pageId), []);
  });

  it("returns the newest messages when a conversation is longer than the limit", async () => {
    const pageId = await newPage();
    const first = await appendTurn(pool, OWNER, turn(pageId));
    assert.ok(first);
    const id = first.conversation.id;
    const turns = CONVERSATION_MESSAGE_LIMIT / 2 + 3;
    for (let index = 1; index < turns; index++) {
      await appendTurn(pool, OWNER, turn(pageId, { conversationId: id, request: { text: `${index} 回目` } }));
    }
    const opened = await getConversation(pool, OWNER, pageId, id);
    assert.equal(opened?.messages.length, CONVERSATION_MESSAGE_LIMIT);
    assert.equal(opened?.conversation.messages, turns * 2);
    // 古い方が落ちて、並びは古い順のまま
    assert.equal(opened?.messages[0]?.seq, turns * 2 - CONVERSATION_MESSAGE_LIMIT + 1);
    assert.equal(opened?.messages.at(-1)?.seq, turns * 2);
  });

  it("stays when the page it was started on is purged from the trash (the page is just forgotten)", async () => {
    const owner = alone();
    const pageId = await newPage(owner);
    const other = await newPage(owner, "残るページ");
    const added = await appendTurn(pool, owner, turn(pageId));
    assert.ok(added);
    assert.ok(await store.deletePage(owner, pageId));
    // ゴミ箱の中のページを開いては読めないが、別のページを開けば会話は読める
    assert.equal(await listConversations(pool, owner, pageId), null);
    assert.deepEqual((await listConversations(pool, owner, other))?.map((item) => item.id), [added.conversation.id]);
    // 保持の日数を過ぎたことにする（purgeTrash は 1 日以上しか受け取らない）
    await pool.query(
      `UPDATE pages
          SET created_at = created_at - make_interval(days => 32),
              updated_at = updated_at - make_interval(days => 32),
              deleted_at = deleted_at - make_interval(days => 31)
        WHERE id = $1`,
      [pageId],
    );
    const purged = await store.purgeTrash();
    assert.ok(purged.pages >= 1);
    // 会話も発言も残り、ページの印だけが外れる（題名も無い）
    const opened = await getConversation(pool, owner, other, added.conversation.id);
    assert.equal(opened?.conversation.pageId, null);
    assert.deepEqual(opened?.messages.map((message) => [message.text, message.pageId, message.pageTitle]), [
      ["整える", null, null],
      ["提案が 1 件あります", null, null],
    ]);
  });

  describe("the AI chat (the AI writes the pages itself)", () => {
    it("keeps the work, the reply and the pages the turn changed", async () => {
      const pageId = await newPage();
      const added = await appendChatTurn(pool, OWNER, {
        pageId,
        input: "見出しを付けて",
        reply: "見出しを 2 つ付けました。",
        items: [
          { kind: "narration", text: "本文を読みます。" },
          { kind: "tool", tool: "read_page", page: "合成のページ", ok: true },
          { kind: "tool", tool: "write_page", page: "合成のページ", ok: true },
        ],
        result: "done",
        changes: [{ pageId, change: "edited", version: 1, revision: 2, chars: 120, delta: 20 }],
      });
      assert.ok(added);
      assert.equal(added.request.text, "見出しを付けて");
      assert.equal(added.result.result, "done");
      assert.equal(added.result.resultCode, null);
      assert.equal((added.result.items as unknown[]).length, 3);
      assert.deepEqual(
        added.result.changes.map((change) => [change.pageId, change.change, change.version, change.revision, change.delta, change.undoneAt]),
        [[pageId, "edited", 1, 2, 20, null]],
      );
      assert.deepEqual([added.result.pageId, added.result.pageTitle], [pageId, "合成のページ"]);

      const opened = await getConversation(pool, OWNER, pageId, added.conversation.id);
      assert.equal(opened?.messages.length, 2);
      assert.equal(opened?.messages[1]?.changes.length, 1);
      assert.equal(opened?.messages[1]?.changes[0]?.title, "合成のページ");
    });

    it("keeps one row per page in a turn (the version stays the one from before the turn)", async () => {
      const pageId = await newPage();
      const added = await appendChatTurn(pool, OWNER, {
        pageId,
        input: "二回直して",
        reply: "直しました。",
        items: [],
        result: "done",
        changes: [
          { pageId, change: "edited", version: 1, revision: 2, chars: 100, delta: 10 },
          { pageId, change: "edited", version: 2, revision: 3, chars: 90, delta: -10 },
        ],
      });
      assert.ok(added);
      assert.deepEqual(
        added.result.changes.map((change) => [change.version, change.revision, change.chars, change.delta]),
        [[1, 3, 90, 0]],
      );
    });

    it("answers the changes only to the owner, and marks the ones that were put back", async () => {
      const pageId = await newPage();
      const added = await appendChatTurn(pool, OWNER, {
        pageId,
        input: "直して",
        reply: "直しました。",
        items: [],
        result: "done",
        changes: [{ pageId, change: "edited", version: 1, revision: 2, chars: 10, delta: 1 }],
      });
      assert.ok(added);
      assert.equal((await getChatChanges(pool, OTHER, pageId, added.result.id)), null);
      assert.equal((await getChatChanges(pool, OWNER, randomUUID(), added.result.id)), null);
      assert.equal((await getChatChanges(pool, OWNER, pageId, added.result.id))?.length, 1);
      // 別のページを開いていても、自分の会話の依頼なら読める（会話はページに縛られない）
      assert.equal((await getChatChanges(pool, OWNER, await newPage(), added.result.id))?.length, 1);

      assert.equal(await markChangesUndone(pool, OTHER, added.result.id, [pageId]), 0);
      assert.equal(await markChangesUndone(pool, OWNER, added.result.id, [pageId]), 1);
      // 戻したものは「戻すもの」には出ない（二度は戻さない）
      assert.deepEqual(await getChatChanges(pool, OWNER, pageId, added.result.id), []);
      assert.equal(await markChangesUndone(pool, OWNER, added.result.id, [pageId]), 0);
      const all = await getChatChanges(pool, OWNER, pageId, added.result.id, { undone: true });
      assert.ok(all?.[0]?.undoneAt);
    });

    it("records a turn that failed or stopped, with the short code", async () => {
      const pageId = await newPage();
      const stopped = await appendChatTurn(pool, OWNER, {
        pageId,
        input: "長いことをして",
        reply: "",
        items: [],
        result: "stopped",
        resultCode: "quota_exceeded",
      });
      assert.equal(stopped?.result.result, "stopped");
      assert.equal(stopped?.result.resultCode, "quota_exceeded");
      // 返答が無いときも発言は残る（何が起きたかが会話に出る）
      assert.equal(stopped?.result.text, "（返答はありません）");
      await assert.rejects(
        () => appendChatTurn(pool, OWNER, { pageId, input: "x", reply: "y", items: [], result: "unknown" as "done" }),
        TypeError,
      );
      await assert.rejects(
        () => appendChatTurn(pool, OWNER, { pageId, input: "x", reply: "y", items: [], result: "done", resultCode: "NOT A CODE" }),
        TypeError,
      );
    });

    it("refuses a change without the version it could be undone to", async () => {
      const owner = alone();
      const pageId = await newPage(owner);
      await assert.rejects(
        () => appendChatTurn(pool, owner, { pageId, input: "x", reply: "y", items: [], result: "done", changes: [{ pageId, change: "edited", revision: 2, chars: 1, delta: 1 }] }),
        TypeError,
      );
      assert.deepEqual(await listConversations(pool, owner, pageId), []);
    });

    it("opens a workspace of the whole folder of the page (its tabs, its recordings and their steps) — and nothing else (#312)", async () => {
      const owner = alone();
      const folder = await store.createPage(owner, { title: "合成のフォルダ", kind: "folder" });
      const note = (await store.createPage(owner, { title: "記事本文", parent: folder.id }))!;
      const second = (await store.createTab(owner, note.id, { name: "英語版" }))!;
      const rec = (await store.createPage(owner, { title: "合成の録音", kind: "rec", parent: folder.id }))!;
      const step = await store.createPage(owner, { title: "文字起こし修正", kind: "step" });
      await pool.query("UPDATE pages SET parent = $2 WHERE id = $1", [step.id, rec.id]);
      const far = await store.createPage(owner, { title: "別の場所" });
      const otherFolder = await store.createPage(owner, { title: "別のフォルダ", kind: "folder" });
      const farInFolder = (await store.createPage(owner, { title: "別のフォルダの中", parent: otherFolder.id }))!;

      const workspace = await listChatWorkspace(pool, owner, note.id);
      assert.deepEqual(workspace?.[0], { id: note.id, title: "記事本文", kind: "note", parent: folder.id, open: true, transcriptOf: null });
      assert.deepEqual(
        workspace?.map((item) => item.title).sort(),
        // 題名はページの名前で、入れ物と全てのタブで同じ（#308）。2 つ目のタブも「記事本文」（タブの名前「英語版」は tab_name）
        ["文字起こし修正", "記事本文", "記事本文", "合成の録音"].sort(),
      );
      assert.ok(!workspace?.some((item) => item.id === far.id || item.id === farInFolder.id || item.id === folder.id || item.id === note.page));
      // 録音の下の段階から開いても同じフォルダ（開いているのは段階）
      const fromStep = await listChatWorkspace(pool, owner, step.id);
      assert.deepEqual(fromStep?.map((item) => [item.title, item.open]).filter(([, open]) => open), [["文字起こし修正", true]]);
      assert.equal(fromStep?.length, 4);
      assert.equal((await listChatWorkspace(pool, owner, second.id))?.length, 4);
      // フォルダの外のページは、そのページだけ
      assert.deepEqual((await listChatWorkspace(pool, owner, far.id))?.map((item) => [item.title, item.open]), [["別の場所", true]]);
      // フォルダ自身・入れ物は開けない（本文を持たない）
      assert.equal(await listChatWorkspace(pool, owner, folder.id), null);
      assert.equal(await listChatWorkspace(pool, owner, note.page!), null);
      // 他人のページ・無いページ・ゴミ箱の中は null
      assert.equal(await listChatWorkspace(pool, OTHER, note.id), null);
      assert.equal(await listChatWorkspace(pool, owner, randomUUID()), null);
      assert.ok(await store.deletePage(owner, far.id));
      assert.equal(await listChatWorkspace(pool, owner, far.id), null);
    });

    it("lists the owner's folders with how many pages are inside, in the order of the list (#356)", async () => {
      const owner = alone();
      const first = await store.createPage(owner, { title: "合成のフォルダ A", kind: "folder" });
      const note = (await store.createPage(owner, { title: "記事本文", parent: first.id }))!;
      await store.createTab(owner, note.id, { name: "英語版" });
      const rec = (await store.createPage(owner, { title: "合成の録音", kind: "rec", parent: first.id }))!;
      const step = await store.createPage(owner, { title: "段階", kind: "step" });
      await pool.query("UPDATE pages SET parent = $2 WHERE id = $1", [step.id, rec.id]);
      const empty = await store.createPage(owner, { title: "合成のフォルダ B", kind: "folder" });
      const trashed = await store.createPage(owner, { title: "ゴミ箱のフォルダ", kind: "folder" });
      assert.ok(await store.deletePage(owner, trashed.id));
      await store.createPage(OTHER, { title: "他人のフォルダ", kind: "folder" });
      // 手動の並び（sort_order）が先、同じなら更新の新しい順
      await pool.query("UPDATE pages SET sort_order = 1 WHERE id = $1", [empty.id]);

      const folders = await listChatFolders(pool, owner);
      // フォルダ A の中: タブ 2 つ・録音・録音の下の段階（入れ物は数えない）
      assert.deepEqual(folders, [
        { id: first.id, title: "合成のフォルダ A", pages: 4 },
        { id: empty.id, title: "合成のフォルダ B", pages: 0 },
      ]);
      assert.deepEqual(await listChatFolders(pool, alone()), []);
    });

    it("lists the pages of a folder or all of the owner's pages, a page of the list at a time, and nothing it must not (#356)", async () => {
      const owner = alone();
      const folder = await store.createPage(owner, { title: "合成のフォルダ", kind: "folder" });
      const note = (await store.createPage(owner, { title: "記事本文", parent: folder.id, blocks: [{ type: "paragraph", content: [{ type: "text", text: "あいうえお" }] }] }))!;
      const tab = (await store.createTab(owner, note.id, { name: "英語版" }))!;
      const rec = (await store.createPage(owner, { title: "合成の録音", kind: "rec", parent: folder.id }))!;
      const step = await store.createPage(owner, { title: "段階", kind: "step" });
      await pool.query("UPDATE pages SET parent = $2 WHERE id = $1", [step.id, rec.id]);
      const outside = await store.createPage(owner, { title: "外のメモ", blocks: [{ type: "paragraph", content: [{ type: "text", text: "かきく" }] }] });
      const gone = await store.createPage(owner, { title: "ゴミ箱のメモ" });
      assert.ok(await store.deletePage(owner, gone.id));
      const others = await store.createPage(OTHER, { title: "他人のメモ" });

      const inside = await listChatPages(pool, owner, { folderId: folder.id });
      assert.ok(inside);
      assert.deepEqual(inside.folder, { id: folder.id, title: "合成のフォルダ" });
      // フォルダの中＝listChatWorkspace と同じ決まり（タブ・録音・録音の下の段階）。フォルダ・入れ物は出ない
      assert.deepEqual(new Set(inside.pages.map((item) => item.id)), new Set([note.id, tab.id, rec.id, step.id]));
      assert.equal(inside.total, 4);
      assert.equal(inside.nextOffset, null);
      const noteRow = inside.pages.find((item) => item.id === note.id)!;
      assert.deepEqual([noteRow.title, noteRow.tab, noteRow.kind, noteRow.folder, noteRow.chars, noteRow.transcriptOf], ["記事本文", null, "note", "合成のフォルダ", 5, null]);
      assert.equal(inside.pages.find((item) => item.id === tab.id)?.tab, "英語版");
      // 録音の下の段階は録音のフォルダに入っている
      assert.equal(inside.pages.find((item) => item.id === step.id)?.folder, "合成のフォルダ");

      const all = await listChatPages(pool, owner, { all: true });
      assert.ok(all);
      assert.equal(all.folder, null);
      assert.deepEqual(new Set(all.pages.map((item) => item.id)), new Set([note.id, tab.id, rec.id, step.id, outside.id]));
      assert.equal(all.pages.find((item) => item.id === outside.id)?.folder, null);
      assert.equal(all.pages.find((item) => item.id === outside.id)?.chars, 3);
      // 更新の新しい順
      const times = all.pages.map((item) => item.updatedAt);
      assert.deepEqual(times, [...times].sort().reverse());
      assert.ok(!all.pages.some((item) => item.id === gone.id || item.id === others.id || item.id === folder.id || item.id === note.page));

      // フォルダが他人のもの・無い・フォルダでない・ゴミ箱の中なら null
      assert.equal(await listChatPages(pool, OTHER, { folderId: folder.id }), null);
      assert.equal(await listChatPages(pool, owner, { folderId: randomUUID() }), null);
      assert.equal(await listChatPages(pool, owner, { folderId: note.id }), null);
      assert.equal(await listChatPages(pool, owner, { folderId: "not-a-page-id" }), null);
      await assert.rejects(() => listChatPages(pool, owner, { all: true }, -1), RangeError);
    });

    it("pages through more than 100 pages with nextOffset (#356)", async () => {
      const owner = alone();
      await pool.query(
        `INSERT INTO pages (owner, kind, title, created_at, updated_at)
         SELECT $1, 'note', '合成のメモ ' || g, now() - make_interval(secs => g), now() - make_interval(secs => g) FROM generate_series(1, 105) AS g`,
        [owner],
      );
      const first = await listChatPages(pool, owner, { all: true });
      assert.equal(first?.total, 105);
      assert.equal(first?.pages.length, 100);
      assert.equal(first?.nextOffset, 100);
      assert.equal(first?.pages[0]?.title, "合成のメモ 1");
      const rest = await listChatPages(pool, owner, { all: true }, 100);
      assert.deepEqual(rest?.pages.map((item) => item.title), ["合成のメモ 101", "合成のメモ 102", "合成のメモ 103", "合成のメモ 104", "合成のメモ 105"]);
      assert.equal(rest?.nextOffset, null);
      const past = await listChatPages(pool, owner, { all: true }, 500);
      assert.deepEqual([past?.total, past?.pages.length, past?.nextOffset], [105, 0, null]);
    });

    it("opens a page to read only when it is the owner's, alive and has a body (getChatReadablePage. #356)", async () => {
      const owner = alone();
      const folder = await store.createPage(owner, { title: "合成のフォルダ", kind: "folder" });
      const note = (await store.createPage(owner, { title: "記事本文", parent: folder.id }))!;
      const rec = (await store.createPage(owner, { title: "合成の録音", kind: "rec", parent: folder.id }))!;
      const transcript = (await store.createPage(owner, { title: "文字起こし", parent: folder.id }))!;
      await pool.query("INSERT INTO page_transcripts (page_id, owner, recording_page_id, engine, language) VALUES ($1, $2, $3, 'synthetic', 'ja')", [transcript.id, owner, rec.id]);
      const gone = await store.createPage(owner, { title: "ゴミ箱のメモ" });
      assert.ok(await store.deletePage(owner, gone.id));

      assert.deepEqual(await getChatReadablePage(pool, owner, note.id), { id: note.id, title: "記事本文", kind: "note", parent: folder.id, transcriptOf: null });
      assert.equal((await getChatReadablePage(pool, owner, transcript.id))?.transcriptOf, rec.id);
      for (const id of [folder.id, note.page!, gone.id, randomUUID(), "not-a-page-id"]) assert.equal(await getChatReadablePage(pool, owner, id), null, id);
      assert.equal(await getChatReadablePage(pool, OTHER, note.id), null);
    });

    it("finds the recording a page comes from and the folder's recipe (chatContextOf)", async () => {
      const owner = alone();
      const folder = await store.createPage(owner, { title: "合成のフォルダ", kind: "folder" });
      await pool.query("UPDATE pages SET recipe = 'synthetic-recipe' WHERE id = $1", [folder.id]);
      const rec = (await store.createPage(owner, { title: "合成の録音", kind: "rec", parent: folder.id }))!;
      const step = await store.createPage(owner, { title: "段階", kind: "step" });
      await pool.query("UPDATE pages SET parent = $2 WHERE id = $1", [step.id, rec.id]);
      const transcript = (await store.createPage(owner, { title: "文字起こし", parent: folder.id }))!;
      await pool.query("UPDATE pages SET made_from = $2::jsonb WHERE id = $1", [transcript.id, JSON.stringify({ kind: "transcript", recording: rec.id, engine: "synthetic" })]);
      const article = (await store.createPage(owner, { title: "記事本文", parent: folder.id }))!;
      await pool.query("UPDATE pages SET made_from = $2::jsonb WHERE id = $1", [article.id, JSON.stringify({ kind: "step", run: randomUUID(), input: transcript.id, inputRevision: 1 })]);
      const copy = (await store.createPage(owner, { title: "複製", parent: folder.id }))!;
      await pool.query("UPDATE pages SET made_from = $2::jsonb WHERE id = $1", [copy.id, JSON.stringify({ kind: "dup", from: article.id })]);
      const plain = (await store.createPage(owner, { title: "ただのメモ", parent: folder.id }))!;
      const outside = await store.createPage(owner, { title: "外のメモ" });

      assert.deepEqual(await chatContextOf(pool, owner, rec.id), { recordingId: rec.id, folderRecipe: "synthetic-recipe" });
      assert.deepEqual(await chatContextOf(pool, owner, step.id), { recordingId: rec.id, folderRecipe: "synthetic-recipe" });
      assert.deepEqual(await chatContextOf(pool, owner, transcript.id), { recordingId: rec.id, folderRecipe: "synthetic-recipe" });
      // 段階の入力 → 文字起こし → 録音、複製 → 記事 → … と系譜をたどる
      assert.deepEqual(await chatContextOf(pool, owner, article.id), { recordingId: rec.id, folderRecipe: "synthetic-recipe" });
      assert.deepEqual(await chatContextOf(pool, owner, copy.id), { recordingId: rec.id, folderRecipe: "synthetic-recipe" });
      assert.deepEqual(await chatContextOf(pool, owner, plain.id), { recordingId: null, folderRecipe: "synthetic-recipe" });
      assert.deepEqual(await chatContextOf(pool, owner, outside.id), { recordingId: null, folderRecipe: null });
      // フォルダ・入れ物・他人・無いページは null
      assert.equal(await chatContextOf(pool, owner, folder.id), null);
      assert.equal(await chatContextOf(pool, owner, rec.page!), null);
      assert.equal(await chatContextOf(pool, OTHER, rec.id), null);
      assert.equal(await chatContextOf(pool, owner, randomUUID()), null);
    });
  });
});
