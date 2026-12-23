import { randomBytes, randomUUID } from "node:crypto";
import type { Database, EditorStore } from "@niho/editor-store";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProvider, Session } from "../auth/types";
import { createFixedWindowLimiter } from "../public-api/rate-limit";
import {
  CLI_RATE_LIMIT,
  approveCliLoginRoute,
  claimCliLoginRoute,
  deleteCliConnectionRoute,
  disconnectCliConnectionRoute,
  listCliConnectionsRoute,
  readCliConnectionRoute,
  runCliTool,
  type CliApiDeps,
} from "./cli-api";

/** DB に触れる前に決まる応答（認証・origin・形・上限）。DB を通す受入は cli-api.pg.test.ts。値は全て合成。 */

const ORIGIN = "http://editor.test";
const newSecret = () => randomBytes(32).toString("base64url");
const newKey = () => `nec_${newSecret()}`;

const notUsed = async (): Promise<Response> => {
  throw new Error("the CLI API never calls the login routes");
};

function auth(session: Session | null): AuthProvider & { getSession: ReturnType<typeof vi.fn> } {
  return { mode: "stub", getSession: vi.fn(async () => session), beginLogin: notUsed, completeLogin: notUsed, logout: notUsed };
}

/** 問い合わせたら失敗する DB（ここまで来ないことを確かめる）。 */
const untouched = {
  store: {} as EditorStore,
  pool: { query: async () => { throw new Error("the database must not be queried"); }, connect: async () => { throw new Error("the database must not be queried"); } } as unknown as Database,
};

function deps(overrides: Partial<CliApiDeps> = {}): CliApiDeps {
  const limiter = createFixedWindowLimiter(CLI_RATE_LIMIT);
  const provider = auth({ userId: "synthetic-user", mode: "stub" });
  return { auth: () => provider, db: () => untouched, limiter: () => limiter, env: {}, ...overrides };
}

function request(method: string, path: string, options: { body?: unknown; raw?: string; headers?: Record<string, string> } = {}): Request {
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { host: "editor.test", ...(body === undefined ? {} : { "content-type": "application/json" }), ...options.headers },
    ...(body === undefined ? {} : { body }),
  });
}

afterEach(() => vi.restoreAllMocks());

describe("session の口", () => {
  const challenge = newSecret();

  it("answers 401 without a session", async () => {
    const anonymous = deps({ auth: () => auth(null) });
    for (const response of [
      await approveCliLoginRoute(request("POST", "/api/cli/login/approve", { body: { challenge }, headers: { origin: ORIGIN } }), anonymous),
      await listCliConnectionsRoute(request("GET", "/api/cli/connections"), anonymous),
      await disconnectCliConnectionRoute(request("DELETE", "/api/cli/connections/x", { headers: { origin: ORIGIN } }), randomUUID(), anonymous),
    ]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
  });

  it("refuses a changing request from another origin or without one", async () => {
    for (const headers of [{}, { origin: "https://evil.example" }, { origin: "null" }] as Record<string, string>[]) {
      expect((await approveCliLoginRoute(request("POST", "/api/cli/login/approve", { body: { challenge }, headers }), deps())).status).toBe(403);
      expect((await disconnectCliConnectionRoute(request("DELETE", "/api/cli/connections/x", { headers }), randomUUID(), deps())).status).toBe(403);
    }
  });

  it("refuses a malformed challenge", async () => {
    for (const body of [{}, { challenge: "short" }, { challenge: `${challenge}=` }, { challenge: 1 }, { challenge, owner: "someone" }, [challenge], null]) {
      const response = await approveCliLoginRoute(request("POST", "/api/cli/login/approve", { body, headers: { origin: ORIGIN } }), deps());
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("受け取り", () => {
  it("refuses a malformed verifier or label, and an oversized body", async () => {
    const verifier = newSecret();
    for (const body of [{ verifier }, { verifier, label: "" }, { verifier, label: "あ".repeat(81) }, { verifier, label: "a\nb" }, { verifier: "short", label: "Mac" }, { verifier, label: "Mac", owner: "x" }, "x"]) {
      expect((await claimCliLoginRoute(request("POST", "/api/cli/login/claim", { body }), deps())).status, JSON.stringify(body)).toBe(400);
    }
    expect((await claimCliLoginRoute(request("POST", "/api/cli/login/claim", { body: { verifier, label: "x".repeat(5000) } }), deps())).status).toBe(413);
  });
});

describe("鍵の口", () => {
  it("never reads the session: a request with only cookies is 401", async () => {
    const provider = auth({ userId: "synthetic-user", mode: "stub" });
    const signedIn = deps({ auth: () => provider });
    const headers = { cookie: "session=synthetic", origin: ORIGIN };
    expect((await runCliTool(request("POST", "/api/cli/tools", { body: { tool: "folders", input: {} }, headers }), signedIn)).status).toBe(401);
    expect((await readCliConnectionRoute(request("GET", "/api/cli/connection", { headers }), signedIn)).status).toBe(401);
    expect((await deleteCliConnectionRoute(request("DELETE", "/api/cli/connection", { headers }), signedIn)).status).toBe(401);
    expect(provider.getSession).not.toHaveBeenCalled();
  });

  it("refuses a malformed Authorization header before the database", async () => {
    for (const authorization of ["", "Bearer", "Bearer ", `Basic ${newKey()}`, `Bearer ${newSecret()}`, `Bearer ${newKey()} ${newKey()}`, newKey()]) {
      expect((await runCliTool(request("POST", "/api/cli/tools", { body: { tool: "folders", input: {} }, headers: { authorization } }), deps())).status, authorization.slice(0, 10)).toBe(401);
    }
  });

  it("allows 120 requests a minute per key, then answers 429 with Retry-After", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const limited = deps({ db: () => null });
    const call = (key: string) => readCliConnectionRoute(request("GET", "/api/cli/connection", { headers: { authorization: `Bearer ${key}` } }), limited);
    const key = newKey();
    for (let count = 0; count < 120; count++) expect((await call(key)).status).toBe(503);
    const refused = await call(key);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "rate_limited" });
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await call(newKey())).status, "another key is counted separately").toBe(503);
  });

  it("does not put the key, the verifier or the body into the log when the database fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = newKey();
    const verifier = newSecret();
    const tool = await runCliTool(request("POST", "/api/cli/tools", { body: { tool: "create", input: { title: "合成の題名", markdown: "合成の本文" } }, headers: { authorization: `Bearer ${key}` } }), deps());
    const claim = await claimCliLoginRoute(request("POST", "/api/cli/login/claim", { body: { verifier, label: "合成の Mac" } }), deps());
    for (const response of [tool, claim]) {
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "internal" });
    }
    const written = JSON.stringify(log.mock.calls);
    for (const secret of [key, verifier, "合成の題名", "合成の本文", "合成の Mac"]) expect(written).not.toContain(secret);
  });
});
