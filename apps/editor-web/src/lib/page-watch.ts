import { useEffect, useRef } from "react";
import { PageRequestError } from "./pages-client";

/** 見えている間に確かめる間隔。隣に並べた AI のアプリに頼んで、書かれるのを見ていられる速さ。 */
export const WATCH_MS = 5_000;
/** しばらく何も無いとき・読めなかったときの間隔。 */
export const WATCH_IDLE_MS = 30_000;
/** 戻った・離れた（ほかのアプリへ移った）・変わっていた のどれかから、短い間隔で確かめ続ける長さ。 */
export const WATCH_LIVELY_MS = 10 * 60_000;
/** 続けて来る合図（visibilitychange と focus）を 1 回にまとめる間隔。 */
const SIGNAL_GAP_MS = 1_000;

/** 確かめた結果。`changed` 載せた・`same` 変わっていない（載せられなかったときも）・`failed` 読めなかった・`gone` 開けない（戻るまで確かめない）。 */
export type WatchResult = "changed" | "same" | "failed" | "gone";

/** ページを読めなかったときの結果。無いページ・見られないページは繰り返しても同じ。ログイン切れ（401）は更新されれば読める。 */
export function watchFailure(error: unknown): WatchResult {
  return error instanceof PageRequestError && (error.status === 403 || error.status === 404) ? "gone" : "failed";
}

/**
 * 開いているページが外（CLI の AI・別の端末）で書き換わったかを、画面が見えている間だけ確かめ続ける。
 * タブ・ウィンドウに戻ったらすぐ、あとは間隔を空けて `check` を呼ぶ。開いた直後は読んだばかりなので呼ばない。
 * ウィンドウが手前でなくても（隣の AI のアプリを使っていても）、見えていれば続ける。`check` は 1 つずつで、重ねない。
 */
export function usePageWatch(check: () => Promise<WatchResult>): void {
  const latest = useRef(check);
  useEffect(() => {
    latest.current = check;
  });
  useEffect(() => {
    let alive = true;
    let checking = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lively = Date.now();
    let checkedAt = Date.now();
    const visible = () => document.visibilityState === "visible";
    const clear = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const later = (failed = false) => {
      clear();
      if (!alive || checking || !visible()) return;
      timer = setTimeout(() => void run(), failed || Date.now() - lively >= WATCH_LIVELY_MS ? WATCH_IDLE_MS : WATCH_MS);
    };
    const run = async () => {
      clear();
      if (!alive || checking || !visible()) return;
      checking = true;
      checkedAt = Date.now();
      const result = await latest.current().catch(() => "failed" as const);
      checking = false;
      if (result === "changed") lively = Date.now();
      if (result !== "gone") later(result === "failed");
    };
    const back = () => {
      if (!visible()) {
        clear();
        return;
      }
      lively = Date.now();
      if (Date.now() - checkedAt < SIGNAL_GAP_MS) later();
      else void run();
    };
    const away = () => {
      lively = Date.now();
      // 待っている 30 秒を短くする。止めている（開けない）ときは動かさない
      if (timer !== null) later();
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    window.addEventListener("blur", away);
    later();
    return () => {
      alive = false;
      clear();
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
      window.removeEventListener("blur", away);
    };
  }, []);
}
