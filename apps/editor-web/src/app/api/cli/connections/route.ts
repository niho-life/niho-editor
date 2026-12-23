import { listCliConnectionsRoute } from "@/server/cli-api";
import { cliDeps } from "@/server/cli-deps";

export const dynamic = "force-dynamic";

/** 本人の有効な接続の一覧（設定 ›「AI との接続」）。 */
export function GET(request: Request): Promise<Response> {
  return listCliConnectionsRoute(request, cliDeps);
}
