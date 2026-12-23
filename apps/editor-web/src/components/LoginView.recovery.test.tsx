// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { refreshAuthSession, router } = vi.hoisted(() => ({
  refreshAuthSession: vi.fn(),
  router: { replace: vi.fn(), refresh: vi.fn() },
}));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/lib/auth-session-refresh", () => ({ refreshAuthSession }));

import { LoginView } from "./LoginView";

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  refreshAuthSession.mockReset();
  router.replace.mockReset();
  router.refresh.mockReset();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function mount(view = <LoginView next="/settings" error={null} recover />) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(view);
  });
  return container;
}

const buttonNames = (view: HTMLElement) => [...view.querySelectorAll("button")].map((button) => button.textContent);

describe("LoginView session recovery", () => {
  it("shows only that it is checking until the refresh answers", async () => {
    refreshAuthSession.mockReturnValue(new Promise(() => undefined));
    const view = await mount();
    expect(view.querySelector('[role="status"]')?.textContent).toBe("ログイン状態を確認しています");
    expect(view.querySelector(".es-gate-marks--moving")).not.toBeNull();
    expect(buttonNames(view)).toEqual([]);
  });

  it("refreshes the server session and asks Next to reread the original page", async () => {
    refreshAuthSession.mockResolvedValue("refreshed");
    await mount();
    expect(refreshAuthSession).toHaveBeenCalledWith({ force: true });
    expect(router.refresh).toHaveBeenCalledOnce();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("continues to normal login when the refresh cookies are no longer valid", async () => {
    refreshAuthSession.mockResolvedValue("unauthorized");
    await mount();
    expect(router.replace).toHaveBeenCalledWith("/auth/login?next=%2Fsettings");
  });

  it("shows the login card once Next has replaced the address, without staying on the checking screen", async () => {
    refreshAuthSession.mockResolvedValue("unauthorized");
    const view = await mount();
    // 同じ画面の query だけが替わるので、部品は作り直されず state が残る
    await act(async () => root!.render(<LoginView next="/settings" error={null} />));
    expect(view.querySelector('[role="status"]')).toBeNull();
    expect(buttonNames(view)).toEqual(["NIHO アカウントで続ける"]);
  });

  it("shows a retry when refresh is temporarily unavailable", async () => {
    refreshAuthSession.mockResolvedValueOnce("unavailable").mockResolvedValueOnce("refreshed");
    const view = await mount();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe("ログイン状態を確認できませんでした。ネットワークを確かめてください。");
    expect(buttonNames(view)).toEqual(["もう一度確認", "NIHO アカウントで続ける"]);
    const retry = [...view.querySelectorAll("button")].find((button) => button.textContent === "もう一度確認");
    expect(retry).toBeDefined();
    await act(async () => retry?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(refreshAuthSession).toHaveBeenCalledTimes(2);
    expect(router.refresh).toHaveBeenCalledOnce();
  });
});

describe("LoginView の画面", () => {
  it("shows the editor's name and one button, with no message", async () => {
    const view = await mount(<LoginView next={null} error={null} />);
    expect(view.querySelector("h1")?.textContent).toBe("NIHO editor にログイン");
    expect(buttonNames(view)).toEqual(["NIHO アカウントで続ける"]);
    expect(view.querySelector('[role="alert"]')).toBeNull();
    expect(refreshAuthSession).not.toHaveBeenCalled();
  });

  it("names the photo app on the photo login", async () => {
    const view = await mount(<LoginView next={null} error={null} startPath="/photo/auth/start" />);
    expect(view.querySelector("h1")?.textContent).toBe("NIHO photo にログイン");
    expect(view.textContent).not.toContain("NIHO editor");
  });

  it("puts the failure inside the card, above the button", async () => {
    const view = await mount(<LoginView next={null} error="forbidden" />);
    expect(view.querySelector('main [role="alert"]')?.textContent).toBe("このアカウントでは入れません。");
    expect(buttonNames(view)).toEqual(["NIHO アカウントで続ける"]);
  });
});
