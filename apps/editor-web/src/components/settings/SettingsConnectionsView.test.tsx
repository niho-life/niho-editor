// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliConnection } from "@niho/editor-store";
import { button, click, mount, shown, unmount, unnamed } from "./settings-test-kit";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

import { SettingsConnectionsView } from "./SettingsConnectionsView";

const NOW = Date.parse("2026-12-23T03:00:00.000Z");
const connection = (id: string, label: string, lastUsedAt: string | null): CliConnection => ({ id, label, createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt, expiresAt: "2027-06-01T00:00:00.000Z" });
const TWO = [connection("c-1", "合成の MacBook", "2026-12-23T00:00:00.000Z"), connection("c-2", "合成の Mac mini", null)];
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  push.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

describe("SettingsConnectionsView（/settings/connections）", () => {
  it("shows each connection with its last use", async () => {
    await mount(<SettingsConnectionsView initial={TWO} now={NOW} />);
    expect(shown()).toContain("合成の MacBook");
    expect(shown()).toContain("最後に使った時刻 3時間前");
    expect(shown()).toContain("まだ使っていません");
    expect(unnamed()).toEqual([]);
  });

  it("removes the row after disconnecting, also when the connection was already gone", async () => {
    await mount(<SettingsConnectionsView initial={TWO} now={NOW} />);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await click("合成の MacBook を切断");
    expect(fetchMock).toHaveBeenCalledWith("/api/cli/connections/c-1", expect.objectContaining({ method: "DELETE", credentials: "same-origin" }));
    expect(button("合成の MacBook を切断")).toBeUndefined();
    expect(shown()).toContain("切断しました");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "not_found" }), { status: 404 }));
    await click("合成の Mac mini を切断");
    expect(shown()).toContain("まだありません");
  });

  it("keeps the row and says so when it fails", async () => {
    await mount(<SettingsConnectionsView initial={TWO} now={NOW} />);
    fetchMock.mockRejectedValueOnce(new TypeError("network"));
    await click("合成の MacBook を切断");
    expect(button("合成の MacBook を切断")).toBeDefined();
    expect(shown()).toContain("通信できませんでした");
  });
});
