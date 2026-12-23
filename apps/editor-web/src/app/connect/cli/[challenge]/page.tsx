import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CLI_CHALLENGE_PATTERN } from "@niho/editor-store";
import { CliConnectView } from "@/components/CliConnectView";
import { cliConfirmationCode } from "@/server/cli-code";
import { requireSession } from "@/server/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "AI との接続を許可" };

/**
 * CLI（Codex・Claude Code が使う `niho-editor`）のログインを、本人が許可する画面（枠の外。docs/architecture/editor-cli.md §2）。
 * 開いただけでは何も残さない（許可は「許可する」を押したときの POST /api/cli/login/approve。「許可しない」は何も送らない）。
 * どのアカウントで許可するかを間違えないよう、session の名前を出す（方式によっては名前が無い）。
 */
export default async function CliConnectPage({ params }: { params: Promise<{ challenge: string }> }) {
  const { challenge } = await params;
  if (!CLI_CHALLENGE_PATTERN.test(challenge)) notFound();
  const session = await requireSession(`/connect/cli/${challenge}`);
  return <CliConnectView challenge={challenge} code={cliConfirmationCode(challenge)} account={session.profile?.name ?? null} />;
}
