/** ブラウザから CLI の接続（#361）の API を呼ぶ（同じ origin。鍵は扱わない）。 */

import { SETTINGS_MESSAGES } from "@/settings/messages";

export type CliConnectionFailure = { ok: false; status: number; error: string | null; message: string };
type Result = { ok: true } | CliConnectionFailure;

const LIMIT = "接続が上限の 20 に達しています。設定の「AI との接続」で使っていないものを切断してから、もう一度押してください";
const FAILED = "できませんでした。もう一度お試しください";

function messageOf(status: number, error: string | null): string {
  if (error === "connection_limit") return LIMIT;
  if (error === "already_approved") return "この接続は許可できません。ターミナルでもう一度 login からやり直してください";
  if (status === 401) return SETTINGS_MESSAGES.signedOut;
  if (status === 403) return SETTINGS_MESSAGES.forbidden;
  return FAILED;
}

async function send(path: string, init: RequestInit): Promise<Result> {
  let response: Response;
  try {
    response = await fetch(path, { credentials: "same-origin", ...init });
  } catch {
    return { ok: false, status: 0, error: null, message: SETTINGS_MESSAGES.network };
  }
  if (response.ok) return { ok: true };
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const error = typeof body?.error === "string" ? body.error : null;
  return { ok: false, status: response.status, error, message: messageOf(response.status, error) };
}

/** 本人が「許可する」を押した。 */
export function approveCliLogin(challenge: string): Promise<Result> {
  return send("/api/cli/login/approve", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challenge }) });
}

/** 切断する。もう無い接続（404）は、切れているので成功と同じに扱う。 */
export async function disconnectCli(id: string): Promise<Result> {
  const result = await send(`/api/cli/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
  return !result.ok && result.status === 404 ? { ok: true } : result;
}
