// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { autoFormResponse } from "@/auth/auto-form";

// CSS のファイルを読めない 2 つの HTML（認証の行き帰り・オフライン）は、使う token の値を自分で持つ。元の token から離れないことを固定する。
const read = (url: string) => readFileSync(new URL(url, import.meta.url), "utf8");
const declared = (css: string) => new Map([...css.matchAll(/(--[\w-]+):\s*([^;}]+)/g)].map((match) => [match[1]!, match[2]!.trim()] as const));
// 後ろの .dark の上書きは読まない（editor は明るい面だけ）
const tokens = new Map([
  ...declared(read("../../../../packages/ui/src/styles/tokens.css").split("\n.dark {")[0]!),
  ...declared(read("../../../../packages/ui/src/styles/editor-tokens.css")),
]);
const resolve = (name: string): string | undefined => {
  const value = tokens.get(name);
  const ref = /^var\((--[\w-]+)\)$/.exec(value ?? "")?.[1];
  return ref ? resolve(ref) : value;
};
const styleOf = (html: string) => /<style[^>]*>([\s\S]*?)<\/style>/.exec(html)?.[1]?.replace(/\/\*[\s\S]*?\*\//g, "") ?? "";

const offline = read("../../public/offline.html");
const autoForm = await autoFormResponse({
  target: "https://target.example.invalid/start", formAction: "'self'", fields: {}, title: "合成", marks: ["editor", "niho"], message: "合成", submitLabel: "続ける",
}).text();

describe.each([["認証の行き帰り（auth/auto-form.ts）", autoForm], ["オフライン（public/offline.html）", offline]])("%s", (_name, html) => {
  const style = styleOf(html);
  const [, root = "", rest = ""] = /:root\s*\{([^}]*)\}([\s\S]*)/.exec(style) ?? [];

  it("持っている色は、editor-tokens.css / tokens.css の値と同じ", () => {
    const own = declared(root);
    expect(own.size).toBeGreaterThan(5);
    for (const [name, value] of own) expect(value, name).toBe(resolve(name));
  });

  it("色は :root の token だけで塗り、使う token はすべて持つ", () => {
    const own = declared(root);
    expect(rest).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    const used = new Set([...rest.matchAll(/var\((--[\w-]+)\)/g)].map((match) => match[1]!));
    expect([...used].sort()).toEqual([...own.keys()].sort());
  });
});

describe("オフラインの画面", () => {
  it("明るい面だけで、手元に置いた絵のほかは何も読み込まない", () => {
    expect(offline).toContain("color-scheme: light;");
    expect(offline).not.toMatch(/prefers-color-scheme|<script|<link|url\(/);
    expect([...offline.matchAll(/\bsrc="([^"]+)"/g)].map((match) => match[1])).toEqual(["/icons/icon-192.png"]);
    expect(offline).toContain('<a href="/">もう一度開く</a>');
  });
});
