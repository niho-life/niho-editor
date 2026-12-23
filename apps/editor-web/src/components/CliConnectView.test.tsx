// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, buttons, click, link, mount, shown, status, unmount } from "./settings/settings-test-kit";
import { CliConnectView } from "./CliConnectView";

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

const view = (account: string | null = "合成 花子") => <CliConnectView challenge={CHALLENGE} code="AB12-CD34" account={account} />;
const names = () => buttons().map((item) => item.textContent);

describe("CliConnectView（/connect/cli/{challenge}）", () => {
  it("does nothing until 許可する is pressed, then approves this challenge once and says it is done", async () => {
    await mount(view());
    expect(shown()).toContain("AB12-CD34");
    expect(shown()).toContain("自分で始めた覚えがなければ、許可しないでください。");
    expect(names()).toEqual(["許可しない", "許可する"]);
    expect(document.activeElement).toBe(document.body);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await click("許可する");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [path, init] = fetchMock.mock.calls[0]!;
    expect([path, init?.method, init?.body]).toEqual(["/api/cli/login/approve", "POST", JSON.stringify({ challenge: CHALLENGE })]);
    expect(status()).toBe("許可しましたこの画面を閉じて、ターミナルか AI の画面に戻ってください。");
    expect(document.activeElement?.tagName).toBe("H1");
    expect(document.activeElement?.textContent).toBe("許可しました");
    expect(link("AI との接続を見る")?.getAttribute("href")).toBe("/settings/connections");
    expect(buttons()).toHaveLength(0);
  });

  it("ignores both buttons while the approval is being sent", async () => {
    await mount(view());
    let answer: (response: Response) => void = () => undefined;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await click("許可する");
    expect(buttons().map((item) => item.getAttribute("aria-disabled"))).toEqual(["true", "true"]);
    await click("許可する");
    await click("許可しない");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(["許可しない", "許可する"]);
    await act(async () => answer(new Response(null, { status: 204 })));
    expect(status()).toContain("許可しました");
  });

  it("sends nothing when 許可しない is pressed, and can go back to the question", async () => {
    await mount(view());
    await click("許可しない");
    expect(status()).toBe("許可しませんでしたAI は接続されていません。この画面は閉じて構いません。");
    expect(document.activeElement?.textContent).toBe("許可しませんでした");
    expect(names()).toEqual(["確認に戻る"]);
    await click("確認に戻る");
    expect(document.activeElement?.textContent).toBe("AI との接続を許可");
    expect(names()).toEqual(["許可しない", "許可する"]);
    expect(shown()).toContain("AB12-CD34");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows which account approves, and leaves the line out when the name is unknown", async () => {
    await mount(view());
    expect(shown()).toContain("合成 花子 のアカウントで許可します");
    await unmount();
    await mount(view(null));
    expect(shown()).not.toContain("のアカウントで許可します");
  });

  it("explains a refusal, keeps the warning, and can be pressed again", async () => {
    await mount(view());
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "connection_limit" }), { status: 409 }));
    await click("許可する");
    expect(shown()).toContain("接続が上限の 20 に達しています");
    expect(shown()).toContain("自分で始めた覚えがなければ、許可しないでください。");
    expect(button("許可する")?.getAttribute("aria-disabled")).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
    await click("許可する");
    expect(shown()).toContain("ログインが切れました");
  });
});
