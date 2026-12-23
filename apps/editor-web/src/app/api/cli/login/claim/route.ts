import { claimCliLoginRoute } from "@/server/cli-api";
import { cliDeps } from "@/server/cli-deps";

export const dynamic = "force-dynamic";

/** CLI が鍵を受け取る（許可のあと 1 回だけ）。 */
export function POST(request: Request): Promise<Response> {
  return claimCliLoginRoute(request, cliDeps);
}
