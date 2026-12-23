import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool as PgPool } from "pg";
import {
  CLI_CHALLENGE_PATTERN,
  CLI_CONNECTION_LIMIT,
  CLI_KEY_PATTERN,
  approveCliLogin,
  authenticateCliKey,
  claimCliLogin,
  cleanCliLabel,
  cliChallengeOf,
  continuesCliWrite,
  listCliConnections,
  recordCliWrite,
  revokeCliConnection,
} from "../src/cli-connections.ts";
import { applyMigrations } from "../src/migrate.ts";

const databaseUrl = process.env.TEST_DATABASE_URL;

// 合成のユーザー ID だけを使う（実在の人の値を入れない）
const OWNER = "synthetic-cli-owner-a";
const OTHER = "synthetic-cli-owner-b";

const newVerifier = () => randomBytes(32).toString("base64url");

describe("CLI の接続の形", () => {
  it("derives the challenge from the verifier string (RFC 7636 S256)", () => {
    // RFC 7636 Appendix B の値
    assert.equal(cliChallengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    assert.match(cliChallengeOf(newVerifier()), CLI_CHALLENGE_PATTERN);
  });

  it("accepts a label of 1 to 80 characters without control characters", () => {
    assert.equal(cleanCliLabel("  合成の Mac.local "), "合成の Mac.local");
    assert.equal(cleanCliLabel("𠮷".repeat(80)), "𠮷".repeat(80));
    for (const bad of ["", "   ", "あ".repeat(81), "a\nb", "a\u0000b", "\u001b[31m", "\ud800", null, 1, undefined]) assert.equal(cleanCliLabel(bad), null, JSON.stringify(bad));
  });
});

describe("CLI の接続（PostgreSQL）", { skip: !databaseUrl }, () => {
  let pool: PgPool;
  let schema = "";

  before(async () => {
    const { Pool } = await import("pg");
    schema = `editor_store_cli_${randomUUID().replaceAll("-", "")}`;
    pool = new Pool({ connectionString: databaseUrl, max: 8, options: `-c search_path=${schema}` });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    const client = await pool.connect();
    try {
      await applyMigrations(client);
    } finally {
      client.release();
    }
  });

  after(async () => {
    if (!pool) return;
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE cli_login_grants, cli_connections");
  });

  /** 許可 → 受け取りまで通して鍵を返す。 */
  async function connect(owner = OWNER, mode: "niho" | "google" | "stub" = "niho", label = "合成の Mac"): Promise<string> {
    const verifier = newVerifier();
    assert.equal(await approveCliLogin(pool, owner, mode, cliChallengeOf(verifier)), "approved");
    const claimed = await claimCliLogin(pool, verifier, label);
    assert.equal(claimed.status, "connected");
    return (claimed as { token: string }).token;
  }

  const count = async (table: string) => Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);

  it("writes nothing before the approval, then hands the key out exactly once", async () => {
    const verifier = newVerifier();
    assert.deepEqual(await claimCliLogin(pool, verifier, "合成の Mac"), { status: "pending" });
    assert.equal(await count("cli_login_grants"), 0);
    assert.equal(await count("cli_connections"), 0);

    assert.equal(await approveCliLogin(pool, OWNER, "niho", cliChallengeOf(verifier)), "approved");
    const first = await claimCliLogin(pool, verifier, "合成の Mac");
    assert.equal(first.status, "connected");
    const { token, expiresAt } = first as { token: string; expiresAt: string };
    assert.match(token, CLI_KEY_PATTERN);
    const days = (Date.parse(expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 179.9 && days < 180.1, `expires in ${days} days`);

    assert.deepEqual(await claimCliLogin(pool, verifier, "合成の Mac"), { status: "pending" });
    assert.equal(await count("cli_login_grants"), 0);
    assert.equal(await count("cli_connections"), 1);
  });

  it("gives the key to one of several simultaneous claims", async () => {
    const verifier = newVerifier();
    await approveCliLogin(pool, OWNER, "niho", cliChallengeOf(verifier));
    const results = await Promise.all(Array.from({ length: 6 }, () => claimCliLogin(pool, verifier, "合成の Mac")));
    assert.deepEqual(results.map((result) => result.status).sort(), ["connected", "pending", "pending", "pending", "pending", "pending"]);
    assert.equal(await count("cli_connections"), 1);
  });

  it("never stores the key or the verifier in plain text", async () => {
    const verifier = newVerifier();
    await approveCliLogin(pool, OWNER, "niho", cliChallengeOf(verifier));
    assert.ok(!JSON.stringify((await pool.query("SELECT * FROM cli_login_grants")).rows).includes(verifier));
    const claimed = (await claimCliLogin(pool, verifier, "合成の Mac")) as { token: string };
    const stored = JSON.stringify((await pool.query("SELECT * FROM cli_connections")).rows);
    assert.ok(!stored.includes(claimed.token) && !stored.includes(claimed.token.slice(4)) && !stored.includes(verifier));
  });

  it("does not hand out a key from an expired approval, and the next approval sweeps expired rows", async () => {
    const verifier = newVerifier();
    await approveCliLogin(pool, OWNER, "niho", cliChallengeOf(verifier));
    const ttl = await pool.query("SELECT extract(epoch FROM expires_at - clock_timestamp()) AS sec FROM cli_login_grants");
    assert.ok(Number(ttl.rows[0].sec) > 290 && Number(ttl.rows[0].sec) <= 300);
    await pool.query("UPDATE cli_login_grants SET expires_at = clock_timestamp() - interval '1 second'");
    assert.deepEqual(await claimCliLogin(pool, verifier, "合成の Mac"), { status: "pending" });
    await approveCliLogin(pool, OTHER, "niho", cliChallengeOf(newVerifier()));
    assert.deepEqual((await pool.query("SELECT owner FROM cli_login_grants")).rows, [{ owner: OTHER }]);
  });

  it("lets the same person approve again, but never replaces another person's approval", async () => {
    const verifier = newVerifier();
    const challenge = cliChallengeOf(verifier);
    assert.equal(await approveCliLogin(pool, OWNER, "niho", challenge), "approved");
    assert.equal(await approveCliLogin(pool, OWNER, "niho", challenge), "approved");
    assert.equal(await approveCliLogin(pool, OTHER, "niho", challenge), "taken");
    const { token } = (await claimCliLogin(pool, verifier, "合成の Mac")) as { token: string };
    assert.equal((await authenticateCliKey(pool, token, "niho"))?.owner, OWNER);
  });

  it("accepts the key only with the login mode it was issued under", async () => {
    const token = await connect(OWNER, "stub");
    assert.equal((await authenticateCliKey(pool, token, "stub"))?.owner, OWNER);
    assert.equal(await authenticateCliKey(pool, token, "niho"), null);
    assert.equal(await authenticateCliKey(pool, token, "google"), null);
  });

  it("refuses unknown, malformed, revoked, and expired keys alike", async () => {
    for (const bad of ["", "nec_", `nec_${newVerifier()}x`, newVerifier(), `nec_${newVerifier()}`]) assert.equal(await authenticateCliKey(pool, bad, "niho"), null);
    const revoked = await connect();
    const { id } = (await authenticateCliKey(pool, revoked, "niho"))!;
    assert.equal(await revokeCliConnection(pool, OWNER, id), true);
    assert.equal(await authenticateCliKey(pool, revoked, "niho"), null);
    const expired = await connect();
    await pool.query("UPDATE cli_connections SET created_at = clock_timestamp() - interval '181 days', expires_at = clock_timestamp() - interval '1 second' WHERE revoked_at IS NULL");
    assert.equal(await authenticateCliKey(pool, expired, "niho"), null);
    assert.deepEqual(await listCliConnections(pool, OWNER), []);
  });

  it("extends the expiry on use, at most once an hour", async () => {
    const token = await connect();
    const read = async () => (await pool.query("SELECT last_used_at, expires_at FROM cli_connections")).rows[0] as { last_used_at: Date | null; expires_at: Date };
    assert.equal((await read()).last_used_at, null);
    await authenticateCliKey(pool, token, "niho");
    const first = await read();
    assert.ok(first.last_used_at);
    await authenticateCliKey(pool, token, "niho");
    assert.deepEqual(await read(), first, "no write within the hour");
    await pool.query("UPDATE cli_connections SET last_used_at = last_used_at - interval '61 minutes', expires_at = expires_at - interval '100 days'");
    const identity = await authenticateCliKey(pool, token, "niho");
    const later = await read();
    assert.ok(later.last_used_at! > first.last_used_at!);
    assert.ok(later.expires_at >= first.expires_at);
    assert.equal(identity?.expiresAt, later.expires_at.toISOString());
  });

  it("lists and revokes only the owner's own connections", async () => {
    await connect(OWNER, "niho", "合成の Mac 1");
    const second = await connect(OWNER, "niho", "合成の Mac 2");
    await connect(OTHER, "niho", "別の人の Mac");
    const mine = await listCliConnections(pool, OWNER);
    assert.deepEqual(mine.map((item) => item.label), ["合成の Mac 1", "合成の Mac 2"]);
    assert.deepEqual(Object.keys(mine[0]!).sort(), ["createdAt", "expiresAt", "id", "label", "lastUsedAt"]);
    const theirs = (await listCliConnections(pool, OTHER))[0]!;
    assert.equal(await revokeCliConnection(pool, OWNER, theirs.id), false);
    assert.equal(await revokeCliConnection(pool, OWNER, randomUUID()), false);
    assert.equal(await revokeCliConnection(pool, OWNER, "not-a-uuid"), false);
    assert.equal((await listCliConnections(pool, OTHER)).length, 1);
    assert.equal(await revokeCliConnection(pool, OWNER, mine[0]!.id), true);
    assert.equal(await revokeCliConnection(pool, OWNER, mine[0]!.id), true, "revoking twice is not an error");
    assert.deepEqual((await listCliConnections(pool, OWNER)).map((item) => item.label), ["合成の Mac 2"]);
    assert.ok(await authenticateCliKey(pool, second, "niho"));
  });

  it(`keeps at most ${CLI_CONNECTION_LIMIT} active connections per person, even when claimed at once`, async () => {
    // 1 つ手前まで埋めて、許可だけ 2 つ先に取っておく
    for (let index = 0; index < CLI_CONNECTION_LIMIT - 1; index++) await connect();
    const verifiers = [newVerifier(), newVerifier()];
    for (const verifier of verifiers) assert.equal(await approveCliLogin(pool, OWNER, "niho", cliChallengeOf(verifier)), "approved");
    const claimed = await Promise.all(verifiers.map((verifier) => claimCliLogin(pool, verifier, "合成の Mac")));
    assert.deepEqual(claimed.map((result) => result.status).sort(), ["connected", "limit"]);
    assert.equal((await listCliConnections(pool, OWNER)).length, CLI_CONNECTION_LIMIT);
    assert.equal(await approveCliLogin(pool, OWNER, "niho", cliChallengeOf(newVerifier())), "limit");
    // 別の人には効かない。1 つ切れば、残っている許可からそのまま受け取れる
    await connect(OTHER);
    await revokeCliConnection(pool, OWNER, (await listCliConnections(pool, OWNER))[0]!.id);
    const waiting = verifiers[claimed.findIndex((result) => result.status === "limit")]!;
    assert.equal((await claimCliLogin(pool, waiting, "合成の Mac")).status, "connected");
  });

  it("remembers the last written page and revision for 30 minutes, per connection", async () => {
    const token = await connect();
    const otherToken = await connect();
    const { id } = (await authenticateCliKey(pool, token, "niho"))!;
    const { id: otherId } = (await authenticateCliKey(pool, otherToken, "niho"))!;
    const pageId = randomUUID();
    assert.equal(await continuesCliWrite(pool, OWNER, id, { pageId, revision: 2 }), false);
    await recordCliWrite(pool, OWNER, id, { pageId, revision: 2 });
    assert.equal(await continuesCliWrite(pool, OWNER, id, { pageId, revision: 2 }), true);
    assert.equal(await continuesCliWrite(pool, OWNER, id, { pageId, revision: 3 }), false, "someone wrote in between");
    assert.equal(await continuesCliWrite(pool, OWNER, id, { pageId: randomUUID(), revision: 2 }), false, "another page");
    assert.equal(await continuesCliWrite(pool, OWNER, otherId, { pageId, revision: 2 }), false, "another connection");
    assert.equal(await continuesCliWrite(pool, OTHER, id, { pageId, revision: 2 }), false, "another owner");
    await recordCliWrite(pool, OTHER, id, { pageId, revision: 9 });
    assert.equal(await continuesCliWrite(pool, OWNER, id, { pageId, revision: 2 }), true, "another owner cannot change it");
    await pool.query("UPDATE cli_connections SET last_write_at = last_write_at - interval '31 minutes'");
    assert.equal(await continuesCliWrite(pool, OWNER, id, { pageId, revision: 2 }), false, "30 minutes passed");
    await recordCliWrite(pool, OWNER, id, { pageId, revision: 2 });
    await recordCliWrite(pool, OWNER, id, null);
    assert.equal(await continuesCliWrite(pool, OWNER, id, { pageId, revision: 2 }), false, "forgotten");
  });

  it("refuses an empty owner and an unknown login mode", async () => {
    await assert.rejects(() => approveCliLogin(pool, "", "niho", cliChallengeOf(newVerifier())), TypeError);
    await assert.rejects(() => approveCliLogin(pool, OWNER, "other" as never, cliChallengeOf(newVerifier())), TypeError);
    await assert.rejects(() => approveCliLogin(pool, OWNER, "niho", "short"), TypeError);
    await assert.rejects(() => listCliConnections(pool, ""), TypeError);
    await assert.rejects(() => revokeCliConnection(pool, "", randomUUID()), TypeError);
  });
});
