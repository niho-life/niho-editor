import { approveCliLoginRoute } from "@/server/cli-api";
import { cliDeps } from "@/server/cli-deps";

export const dynamic = "force-dynamic";

/** CLI のログインを許可する（本人の session ＋ 同じ origin）。 */
export function POST(request: Request): Promise<Response> {
  return approveCliLoginRoute(request, cliDeps);
}
