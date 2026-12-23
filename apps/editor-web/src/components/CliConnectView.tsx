"use client";

import { useState } from "react";
import { CliConnectScreen, type CliConnectScreenProps } from "niho-docs-ui/shell";
import { approveCliLogin } from "@/lib/cli-connections-client";
import { GateFrame } from "./GateFrame";

/**
 * CLI のログインの許可（枠の外。`/connect/cli/{challenge}`）。確認番号はサーバーが challenge から作る。
 * 「許可しない」はこの画面の中だけの状態で、サーバーへは何も送らない（許可の前は何も残っていないので、消すものが無い）。
 */
export function CliConnectView({ challenge, code, account }: { challenge: string; code: string; account: string | null }) {
  const [state, setState] = useState<Pick<CliConnectScreenProps, "step"> & { error: string | null }>({ step: "ask", error: null });
  const approve = async () => {
    setState({ step: "sending", error: null });
    const result = await approveCliLogin(challenge);
    setState(result.ok ? { step: "done", error: null } : { step: "ask", error: result.message });
  };
  return (
    <GateFrame>
      <CliConnectScreen
        code={code}
        account={account}
        step={state.step}
        error={state.error}
        onApprove={() => void approve()}
        onDeny={() => setState({ step: "denied", error: null })}
        onBack={() => setState({ step: "ask", error: null })}
        manageHref="/settings/connections"
      />
    </GateFrame>
  );
}
