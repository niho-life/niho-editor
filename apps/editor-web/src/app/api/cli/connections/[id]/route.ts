import { disconnectCliConnectionRoute } from "@/server/cli-api";
import { cliDeps } from "@/server/cli-deps";

export const dynamic = "force-dynamic";

/** 接続を切断する。 */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  return disconnectCliConnectionRoute(request, id, cliDeps);
}
