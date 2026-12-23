import { deleteCliConnectionRoute, readCliConnectionRoute } from "@/server/cli-api";
import { cliDeps } from "@/server/cli-deps";

export const dynamic = "force-dynamic";

/** この鍵の接続（`status`）。 */
export function GET(request: Request): Promise<Response> {
  return readCliConnectionRoute(request, cliDeps);
}

/** この鍵の接続を切る（`logout`）。 */
export function DELETE(request: Request): Promise<Response> {
  return deleteCliConnectionRoute(request, cliDeps);
}
