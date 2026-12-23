import type { Metadata } from "next";
import { listCliConnections } from "@niho/editor-store";
import { StoreUnavailable } from "@/components/Notice";
import { SettingsConnectionsView } from "@/components/settings/SettingsConnectionsView";
import { getPool } from "@/server/db";
import { requireSession } from "@/server/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "AI との接続" };

/** 要求の時刻（react-hooks/purity は component の中の Date.now() を断るので関数に分ける。このページは要求ごとに描く）。 */
function requestTime(): number {
  return Date.now();
}

/** 設定 › AI との接続（CLI の接続の一覧と切断。#361）。 */
export default async function SettingsConnectionsPage() {
  const session = await requireSession("/settings/connections");
  const pool = getPool();
  if (!pool) return <StoreUnavailable />;
  return <SettingsConnectionsView key={session.userId} initial={await listCliConnections(pool, session.userId)} now={requestTime()} />;
}
