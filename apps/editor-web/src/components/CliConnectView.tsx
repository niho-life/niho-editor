"use client";

import { useState } from "react";
import "niho-ui/styles/tokens.css";
import "niho-ui/styles/editor-tokens.css";
import "niho-docs-ui/styles/tokens.css";
import "niho-docs-ui/styles/shell.css";
import { CliConnectScreen } from "niho-docs-ui/shell";
import { approveCliLogin } from "@/lib/cli-connections-client";

/** CLI のログインの許可（枠の外。`/connect/cli/{challenge}`）。確認番号はサーバーが challenge から作る。 */
export function CliConnectView({ challenge, code }: { challenge: string; code: string }) {
  const [state, setState] = useState<{ step: "ask" | "sending" | "done"; error: string | null }>({ step: "ask", error: null });
  const approve = async () => {
    setState({ step: "sending", error: null });
    const result = await approveCliLogin(challenge);
    setState(result.ok ? { step: "done", error: null } : { step: "ask", error: result.message });
  };
  return (
    <div data-docs-app-root="" data-docs-shared-ui="" style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column" }}>
      <div style={{ flex: 1, minHeight: 0 }}>
        <CliConnectScreen code={code} done={state.step === "done"} busy={state.step === "sending"} error={state.error} onApprove={() => void approve()} />
      </div>
    </div>
  );
}
