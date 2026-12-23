// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WATCH_IDLE_MS, WATCH_LIVELY_MS, WATCH_MS, usePageWatch, type WatchResult } from "./page-watch";

let root: Root | null = null;
const check = vi.fn<() => Promise<WatchResult>>();

function Watch() {
  usePageWatch(check);
  return null;
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const signal = (target: EventTarget, name: string) => act(async () => { target.dispatchEvent(new Event(name)); });
function setVisibility(value: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
  return signal(document, "visibilitychange");
}

beforeEach(async () => {
  vi.useFakeTimers();
  check.mockReset().mockResolvedValue("same");
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<Watch />));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  delete (document as { visibilityState?: string }).visibilityState;
  vi.useRealTimers();
});

describe("usePageWatch", () => {
  it("checks at the short interval while visible, not right after opening, and stops when unmounted", async () => {
    expect(check).not.toHaveBeenCalled();
    await advance(WATCH_MS);
    expect(check).toHaveBeenCalledTimes(1);
    await advance(WATCH_MS * 2);
    expect(check).toHaveBeenCalledTimes(3);
    await act(async () => root!.unmount());
    root = null;
    await advance(WATCH_IDLE_MS * 2);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("does not check while hidden, and checks once at once on coming back (visibilitychange and focus together)", async () => {
    await advance(2000);
    await setVisibility("hidden");
    await advance(WATCH_IDLE_MS * 4);
    expect(check).not.toHaveBeenCalled();
    await setVisibility("visible");
    await signal(window, "focus");
    expect(check).toHaveBeenCalledTimes(1);
    await advance(WATCH_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("slows down after a quiet while, and speeds up when the user leaves for another app or the page changed", async () => {
    await advance(WATCH_LIVELY_MS + WATCH_IDLE_MS);
    check.mockClear();
    await advance(WATCH_IDLE_MS * 2);
    expect(check).toHaveBeenCalledTimes(2);
    await signal(window, "blur");
    await advance(WATCH_MS);
    expect(check).toHaveBeenCalledTimes(3);
    await advance(WATCH_LIVELY_MS + WATCH_IDLE_MS);
    check.mockReset().mockResolvedValueOnce("changed").mockResolvedValue("same");
    // 30 秒の待ちのどこにいても、次の確認までは 30 秒以内
    for (let waited = 0; waited < WATCH_IDLE_MS && check.mock.calls.length === 0; waited += 1000) await advance(1000);
    expect(check).toHaveBeenCalledTimes(1);
    await advance(WATCH_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("waits longer after a failure, and after `gone` waits for the user to come back", async () => {
    check.mockResolvedValueOnce("failed").mockResolvedValueOnce("gone");
    await advance(WATCH_MS);
    await advance(WATCH_IDLE_MS - 1);
    expect(check).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(check).toHaveBeenCalledTimes(2);
    await signal(window, "blur");
    await advance(WATCH_IDLE_MS * 4);
    expect(check).toHaveBeenCalledTimes(2);
    await signal(window, "focus");
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("never runs two checks at once", async () => {
    let finish: (result: WatchResult) => void = () => undefined;
    check.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await advance(WATCH_MS);
    await advance(2000);
    await signal(window, "focus");
    await advance(WATCH_IDLE_MS);
    expect(check).toHaveBeenCalledTimes(1);
    await act(async () => finish("same"));
    await advance(WATCH_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });
});
