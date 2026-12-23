import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CLI_CHALLENGE_PATTERN } from "@niho/editor-store";
import { CliConnectView } from "@/components/CliConnectView";
import { cliConfirmationCode } from "@/server/cli-code";
import { requireSession } from "@/server/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "接続を許可" };

/**
 * CLI（Codex・Claude Code が使う `niho-editor`）のログインを、本人が許可する画面（枠の外。docs/architecture/editor-cli.md §2）。
 * 開いただけでは何も残さない（許可は「許可」を押したときの POST /api/cli/login/approve）。
 */
export default async function CliConnectPage({ params }: { params: Promise<{ challenge: string }> }) {
  const { challenge } = await params;
  if (!CLI_CHALLENGE_PATTERN.test(challenge)) notFound();
  await requireSession(`/connect/cli/${challenge}`);
  return <CliConnectView challenge={challenge} code={cliConfirmationCode(challenge)} />;
}
