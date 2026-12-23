import { MarkPaths } from "./gate";

/**
 * 左上のアプリ名とアイコン（オーナー決定 2026-11-06）。いつも画面の左上端（#311）。一覧が枠の左上にあるときは一覧の上の 1 行の左（ShellSidebar）、
 * それ以外は枠のアプリ名の帯（EditorShell。一覧をしまったときは「一覧を出す」の左隣）に出す。
 * 絵は Mac アプリの apps/docs/src-tauri/icons/icon.svg のグリフ（書類と筆。値は marks.ts の editor）を、全面の地の中央に置いたもの
 * （apps/editor-web/scripts/build-icons.mjs が PWA の maskable アイコンに同じ置き方で描いている）。
 * 地は CSS の color（`.es-brand svg`）を currentColor で受ける。
 */
export function ShellBrand() {
  return (
    // 素の span に aria-label は付けられない（axe の aria-prohibited-attr）ので、絵と文字をまとめて 1 つの img として名前を持たせる
    <span className="es-brand" role="img" aria-label="Editor">
      <svg viewBox="0 0 256 256" aria-hidden="true" focusable="false">
        <rect width="256" height="256" fill="currentColor" />
        <g transform="translate(128 128) scale(2.05) translate(-50 -50)">
          <MarkPaths name="editor" />
        </g>
      </svg>
      <span aria-hidden="true">Editor</span>
    </span>
  );
}
