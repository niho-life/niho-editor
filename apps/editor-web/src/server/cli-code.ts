import { createHash } from "node:crypto";

/**
 * 確認番号（`XXXX-XXXX`）。CLI（packages/editor-cli/bin/niho-editor.mjs の confirmationCode）と同じ計算で、
 * ターミナルと許可の画面の両方に出す（docs/architecture/editor-cli.md §2）。
 */
export function cliConfirmationCode(challenge: string): string {
  const digits = createHash("sha256").update(`niho-editor-cli:${challenge}`, "utf8").digest("hex").slice(0, 8).toUpperCase();
  return `${digits.slice(0, 4)}-${digits.slice(4)}`;
}
