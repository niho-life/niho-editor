"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { GateMarks, GateNote, GateScreen, LoginScreen } from "niho-docs-ui/shell";
import type { LoginError } from "@/auth/return-to";
import { refreshAuthSession } from "@/lib/auth-session-refresh";
import { GateFrame } from "./GateFrame";

/** 失敗の知らせ（どのアカウントだったか・何が起きたかは出さない）。 */
const MESSAGES: Readonly<Record<LoginError, string>> = {
  unavailable: "ログインできませんでした。もう一度お試しください。",
  forbidden: "このアカウントでは入れません。",
};

/**
 * ログインの画面（枠の外）。既定は `/auth/login/start`、写真だけは限定した prop で `/photo/auth/start` へ移る。
 * next はサーバーで用途ごとの safeReturnTo を通した戻り先（既定の画面なら null）。
 * recover のときは、先にログイン状態を確かめ直す（その間は「確認しています」だけを出し、だめならログインのカードに戻す）。
 */
export type LoginStartPath = "/auth/login/start" | "/photo/auth/start";

export function loginStartLocation(startPath: LoginStartPath, next: string | null): string {
  return `${startPath}${next ? `?next=${encodeURIComponent(next)}` : ""}`;
}

export function LoginView({ next, error, startPath = "/auth/login/start", recover = false }: {
  next: string | null;
  error: LoginError | null;
  startPath?: LoginStartPath;
  recover?: boolean;
}) {
  const router = useRouter();
  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  const [recoveryStatus, setRecoveryStatus] = useState<"checking" | "unavailable" | null>(recover ? "checking" : null);

  useEffect(() => {
    if (!recover) return;
    let active = true;
    let busyAttempts = 0;
    let retryTimer: number | undefined;

    const attemptRecovery = async () => {
      setRecoveryStatus("checking");
      const result = await refreshAuthSession({ force: true });
      if (!active) return;
      if (result === "refreshed" || result === "skipped") {
        router.refresh();
      } else if (result === "unauthorized") {
        const params = new URLSearchParams();
        if (next) params.set("next", next);
        const query = params.toString();
        router.replace(query ? `/auth/login?${query}` : "/auth/login");
      } else if (result === "busy" && busyAttempts < 8) {
        busyAttempts += 1;
        retryTimer = window.setTimeout(() => void attemptRecovery(), 300);
      } else {
        setRecoveryStatus("unavailable");
      }
    };

    void attemptRecovery();
    return () => {
      active = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [next, recoveryAttempt, recover, router]);

  // 続けられないと分かって通常のログインへ移ったあとは、recover が外れる（同じ画面なので state は残る）。残った「確認中」を出し続けない
  const status = recover ? recoveryStatus : null;
  if (status === "checking") {
    return (
      <GateFrame>
        <GateScreen visual={<GateMarks marks={["editor", "niho"]} moving />} bare>
          <p role="status">ログイン状態を確認しています</p>
        </GateScreen>
      </GateFrame>
    );
  }
  const unavailable = status === "unavailable";
  return (
    <GateFrame>
      <LoginScreen
        app={startPath === "/photo/auth/start" ? "photo" : "editor"}
        notice={
          <>
            {error && <GateNote tone="danger" alert>{MESSAGES[error]}</GateNote>}
            {unavailable && <GateNote tone="danger" alert>ログイン状態を確認できませんでした。ネットワークを確かめてください。</GateNote>}
          </>
        }
        onRetry={unavailable ? () => setRecoveryAttempt((attempt) => attempt + 1) : undefined}
        onLogin={() => window.location.assign(loginStartLocation(startPath, next))}
      />
    </GateFrame>
  );
}
