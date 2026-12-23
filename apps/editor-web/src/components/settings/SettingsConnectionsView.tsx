"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { CliConnection } from "@niho/editor-store";
import { formatWhen } from "niho-docs-ui/page/when";
import { EditorSettingsConnectionsPage } from "niho-docs-ui/shell";
import { disconnectCli } from "@/lib/cli-connections-client";

/** AI との接続（`/settings/connections`）。切断できたら、その行をその場で消す。時刻はページを開いたときのもの。 */
export function SettingsConnectionsView({ initial, now }: { initial: CliConnection[]; now: number }) {
  const router = useRouter();
  const [connections, setConnections] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const disconnect = async (id: string) => {
    setBusy(true);
    setStatus("切断しています…");
    const result = await disconnectCli(id);
    if (result.ok) setConnections((current) => current.filter((connection) => connection.id !== id));
    setStatus(result.ok ? "切断しました" : result.message);
    setBusy(false);
  };
  return (
    <EditorSettingsConnectionsPage
      status={status}
      busy={busy}
      connections={connections.map(({ id, label, lastUsedAt }) => ({ id, name: label, lastUsed: lastUsedAt === null ? null : formatWhen(lastUsedAt, now) }))}
      onDisconnect={(id) => void disconnect(id)}
      onNavigate={(href) => router.push(href)}
    />
  );
}
