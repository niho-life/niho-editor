import { runCliTool } from "@/server/cli-api";
import { cliDeps } from "@/server/cli-deps";

export const dynamic = "force-dynamic";

/** CLI の道具（`{ tool, input }`）。鍵だけで本人を決める。 */
export function POST(request: Request): Promise<Response> {
  return runCliTool(request, cliDeps);
}
