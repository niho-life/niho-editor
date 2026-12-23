import { createHash, randomBytes } from "node:crypto";
import { EDITOR_AUTH_MODES, type EditorAuthMode } from "./native-audio-cache.ts";
import { assertOwner, isStorableText, rollback, type Connectable } from "./recordings.ts";
import { isPageId, isPositiveInteger } from "./store.ts";
import type { OwnerId, Queryable } from "./types.ts";

/**
 * CLI の接続（#361。docs/architecture/editor-cli.md §2・§3・§5。migration `..._cli_connections`）。
 *
 * - 許可（本人の session）→ 受け取り（verifier を持つ CLI）の 2 段。受け取りは 1 つの transaction で、1 つの許可につき 1 回だけ。
 * - 鍵の平文は受け取りの戻り値にだけ入る。DB にはハッシュだけを置き、エラーの文言・ログに入れない。
 * - 本人の操作は全て owner で絞る。時刻は DB の時計だけを使う（instance の時計のずれで期限が変わらないように）。
 */

/** `base64url(sha256(verifier))`。verifier も 32 byte の base64url なので同じ形。 */
export const CLI_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** 鍵の形（`nec_` ＋ 32 byte の base64url）。 */
export const CLI_KEY_PATTERN = /^nec_[A-Za-z0-9_-]{43}$/;
/** 接続の名前の長さの上限（文字。migration の CHECK と同じ）。 */
export const CLI_LABEL_MAX_CHARS = 80;
/** 1 人が持てる有効な接続の数。 */
export const CLI_CONNECTION_LIMIT = 20;

/** 許可が残る時間。 */
const GRANT_TTL = "interval '5 minutes'";
/** 鍵の期限（使うたびに延びる）。 */
const CONNECTION_TTL = "interval '180 days'";
/** 前に延ばしてから、次に延ばすまでの間隔（書き込みを減らす）。 */
const EXTEND_INTERVAL = "interval '1 hour'";
/** 続けて書いたとみなす、前の書き込みからの時間（§5「版をまとめる」）。 */
const WRITE_CHAIN_WINDOW = "interval '30 minutes'";

/** 有効な接続（切断していない・期限の中）。 */
const ACTIVE = "revoked_at IS NULL AND expires_at > clock_timestamp()";

export type CliConnection = {
  id: string;
  label: string;
  createdAt: string;
  /** 最後に使った時刻（1 時間の粗さ。まだ使っていなければ null）。 */
  lastUsedAt: string | null;
  expiresAt: string;
};

/** 鍵の照合が通った接続。 */
export type CliIdentity = { id: string; owner: OwnerId; label: string; expiresAt: string };

/** `taken` は、同じ challenge を別の人が先に許可している（何も書かない）。 */
export type CliApproveResult = "approved" | "limit" | "taken";

export type CliClaimResult = { status: "pending" } | { status: "limit" } | { status: "connected"; token: string; expiresAt: string };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** verifier（文字列のまま）→ challenge。 */
export function cliChallengeOf(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

/** 接続の名前（前後の空白を除いて 1〜80 文字・制御文字なし）。合わなければ null。 */
export function cleanCliLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  if (label === "" || Array.from(label).length > CLI_LABEL_MAX_CHARS || /\p{Cc}/u.test(label) || !isStorableText(label)) return null;
  return label;
}

function assertAuthMode(authMode: EditorAuthMode): void {
  if (!(EDITOR_AUTH_MODES as readonly string[]).includes(authMode)) throw new TypeError("editor-store: unknown auth mode");
}

async function atLimit(db: Queryable, owner: OwnerId): Promise<boolean> {
  const result = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM cli_connections WHERE owner = $1 AND ${ACTIVE}`, [owner]);
  return (result.rows[0]?.count ?? 0) >= CLI_CONNECTION_LIMIT;
}

/**
 * 本人が画面で「許可」を押した。challenge を 5 分だけ残す（同じ人がもう一度押したら 5 分を数え直す）。
 * 接続が上限なら残さない（画面で切断してもらう）。期限切れの行はここで消す。
 */
export async function approveCliLogin(db: Queryable, owner: OwnerId, authMode: EditorAuthMode, challenge: string): Promise<CliApproveResult> {
  assertOwner(owner);
  assertAuthMode(authMode);
  if (!CLI_CHALLENGE_PATTERN.test(challenge)) throw new TypeError("editor-store: malformed challenge");
  if (await atLimit(db, owner)) return "limit";
  await db.query("DELETE FROM cli_login_grants WHERE expires_at <= clock_timestamp()");
  const result = await db.query(
    `INSERT INTO cli_login_grants (challenge, owner, auth_mode, expires_at)
     VALUES ($1, $2, $3, clock_timestamp() + ${GRANT_TTL})
     ON CONFLICT (challenge) DO UPDATE SET auth_mode = EXCLUDED.auth_mode, expires_at = EXCLUDED.expires_at
      WHERE cli_login_grants.owner = EXCLUDED.owner
     RETURNING challenge`,
    [challenge, owner, authMode],
  );
  return result.rows.length > 0 ? "approved" : "taken";
}

/**
 * CLI が verifier を示して鍵を受け取る。1 つの transaction で許可の行を消してから接続を足すので、
 * 同じ許可で 2 回は受け取れない（同時に来ても、行を消せた 1 つだけ）。まだ許可が無い・切れた・形が違うは区別せず `pending`。
 * 接続が上限なら許可の行は残す（切断してもらえば、期限の中なら続きから受け取れる）。
 */
export async function claimCliLogin(db: Connectable, verifier: string, label: string): Promise<CliClaimResult> {
  const name = cleanCliLabel(label);
  if (name === null) throw new TypeError("editor-store: malformed connection label");
  if (!CLI_CHALLENGE_PATTERN.test(verifier)) return { status: "pending" };
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const grant = await client.query<{ owner: string; auth_mode: EditorAuthMode }>(
      "DELETE FROM cli_login_grants WHERE challenge = $1 AND expires_at > clock_timestamp() RETURNING owner, auth_mode",
      [cliChallengeOf(verifier)],
    );
    const row = grant.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return { status: "pending" };
    }
    // 同じ人の受け取りを 1 つずつにして、上限を数え間違えない
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`cli_connections:${row.owner}`]);
    if (await atLimit(client, row.owner)) {
      await client.query("ROLLBACK");
      return { status: "limit" };
    }
    const token = `nec_${randomBytes(32).toString("base64url")}`;
    const inserted = await client.query<{ expires_at: Date }>(
      `INSERT INTO cli_connections (owner, auth_mode, label, sha256, expires_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() + ${CONNECTION_TTL})
       RETURNING expires_at`,
      [row.owner, row.auth_mode, name, sha256Hex(token)],
    );
    await client.query("COMMIT");
    return { status: "connected", token, expiresAt: inserted.rows[0]!.expires_at.toISOString() };
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * 鍵の照合。形が違う・知らない・切断した・期限切れ・ログインの方式が違うは、区別せず null（呼び出し側は同じ 401 にする）。
 * 通ったら期限と最後に使った時刻を進める（前に進めてから 1 時間は書かない）。
 */
export async function authenticateCliKey(db: Queryable, token: string, authMode: EditorAuthMode): Promise<CliIdentity | null> {
  assertAuthMode(authMode);
  if (!CLI_KEY_PATTERN.test(token)) return null;
  const found = await db.query<{ id: string; owner: string; label: string; expires_at: Date; stale: boolean }>(
    `SELECT id, owner, label, expires_at,
            (last_used_at IS NULL OR last_used_at <= clock_timestamp() - ${EXTEND_INTERVAL}) AS stale
       FROM cli_connections
      WHERE sha256 = $1 AND auth_mode = $2 AND ${ACTIVE}`,
    [sha256Hex(token), authMode],
  );
  const row = found.rows[0];
  if (!row) return null;
  let expiresAt = row.expires_at;
  if (row.stale) {
    const extended = await db.query<{ expires_at: Date }>(
      `UPDATE cli_connections
          SET last_used_at = clock_timestamp(), expires_at = clock_timestamp() + ${CONNECTION_TTL}
        WHERE id = $1 AND ${ACTIVE}
        RETURNING expires_at`,
      [row.id],
    );
    // 照合と延長のあいだに切断された
    if (!extended.rows[0]) return null;
    expiresAt = extended.rows[0].expires_at;
  }
  return { id: row.id, owner: row.owner, label: row.label, expiresAt: expiresAt.toISOString() };
}

/** 本人の有効な接続（作った順）。 */
export async function listCliConnections(db: Queryable, owner: OwnerId): Promise<CliConnection[]> {
  assertOwner(owner);
  const result = await db.query<{ id: string; label: string; created_at: Date; last_used_at: Date | null; expires_at: Date }>(
    `SELECT id, label, created_at, last_used_at, expires_at FROM cli_connections WHERE owner = $1 AND ${ACTIVE} ORDER BY created_at, id`,
    [owner],
  );
  return result.rows.map((row) => ({
    id: row.id,
    label: row.label,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
    expiresAt: row.expires_at.toISOString(),
  }));
}

/** 切断する（次の照合から通らない。もう切れているものは時刻を変えずに成功）。本人の接続でなければ false。 */
export async function revokeCliConnection(db: Queryable, owner: OwnerId, id: string): Promise<boolean> {
  assertOwner(owner);
  if (!isPageId(id)) return false;
  const result = await db.query(
    "UPDATE cli_connections SET revoked_at = COALESCE(revoked_at, clock_timestamp()) WHERE owner = $1 AND id = $2 RETURNING id",
    [owner, id],
  );
  return result.rows.length > 0;
}

/** この接続が最後に本文を書いたページと、書いたあとの revision を残す。null は忘れる（次の書き込みは必ず版を作る）。 */
export async function recordCliWrite(db: Queryable, owner: OwnerId, id: string, write: { pageId: string; revision: number } | null): Promise<void> {
  assertOwner(owner);
  if (write !== null && (!isPageId(write.pageId) || !isPositiveInteger(write.revision))) throw new TypeError("editor-store: malformed cli write");
  await db.query(
    `UPDATE cli_connections
        SET last_write_page_id = $3::uuid, last_write_revision = $4::integer,
            last_write_at = CASE WHEN $3::uuid IS NULL THEN NULL ELSE clock_timestamp() END
      WHERE owner = $1 AND id = $2`,
    [owner, id, write?.pageId ?? null, write?.revision ?? null],
  );
}

/**
 * この接続の最後の書き込みが、同じページの `revision`（これから書く前の版）で、30 分以内か。
 * true なら、書く前の本文はこの接続が書いたもの（あいだに誰も書いていない）なので、版をまとめてよい（§5）。
 */
export async function continuesCliWrite(db: Queryable, owner: OwnerId, id: string, write: { pageId: string; revision: number }): Promise<boolean> {
  assertOwner(owner);
  if (!isPageId(write.pageId) || !isPositiveInteger(write.revision)) return false;
  const result = await db.query(
    `SELECT 1 FROM cli_connections
      WHERE owner = $1 AND id = $2 AND last_write_page_id = $3 AND last_write_revision = $4
        AND last_write_at > clock_timestamp() - ${WRITE_CHAIN_WINDOW}`,
    [owner, id, write.pageId, write.revision],
  );
  return result.rows.length > 0;
}
