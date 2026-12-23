// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, buttons, click, mount, shown, unmount } from "./settings/settings-test-kit";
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

describe("CliConnectView（/connect/cli/{challenge}）", () => {
  it("does nothing until 許可 is pressed, then approves this challenge once and says it is done", async () => {
    await mount(<CliConnectView challenge={CHALLENGE} code="AB12-CD34" />);
    expect(shown()).toContain("AB12-CD34");
    expect(shown()).toContain("自分で始めた覚えがなければ、許可しないでください。");
    expect(buttons()).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await click("許可");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [path, init] = fetchMock.mock.calls[0]!;
    expect([path, init?.method, init?.body]).toEqual(["/api/cli/login/approve", "POST", JSON.stringify({ challenge: CHALLENGE })]);
    expect(shown()).toContain("許可しました。この画面は閉じて構いません。");
    expect(document.activeElement?.textContent).toContain("許可しました");
    expect(buttons()).toHaveLength(0);
  });

  it("explains a refusal and can be pressed again", async () => {
    await mount(<CliConnectView challenge={CHALLENGE} code="AB12-CD34" />);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "connection_limit" }), { status: 409 }));
    await click("許可");
    expect(shown()).toContain("接続が上限の 20 に達しています");
    expect(button("許可")?.getAttribute("aria-disabled")).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
    await click("許可");
    expect(shown()).toContain("ログインが切れました");
  });
});
