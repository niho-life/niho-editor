import { readFileSync } from "node:fs";
import postcss, { type AtRule, type Declaration, type Node, type Rule } from "postcss";
import { describe, expect, it } from "vitest";

/* 枠の外の画面（ログイン・接続の許可・行き止まり）の gate.css。shell.css（shell-css.test.ts）と同じ決まりを、これだけで守る。 */
const css = readFileSync(new URL("../styles/gate.css", import.meta.url), "utf8");
const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
const root = postcss.parse(css);
const PREFIX = ":where([data-docs-app-root]):where([data-docs-shared-ui]) ";

const rules: Rule[] = [];
root.walkRules((rule) => {
  for (let parent: Node | undefined = rule.parent; parent; parent = parent.parent) {
    if (parent.type === "atrule" && (parent as AtRule).name.endsWith("keyframes")) return;
  }
  rules.push(rule);
});
const decls = (rule: Rule) => rule.nodes.filter((node): node is Declaration => node.type === "decl");
/** @media の外のルールの宣言。 */
const bodyOf = (selector: string) => {
  const rule = rules.find((item) => item.parent?.type === "root" && item.selectors.includes(`${PREFIX}${selector}`));
  return rule ? decls(rule).map((node) => `${node.prop}:${node.value}`).join(";") : "";
};

describe("gate.css（枠の外の画面）", () => {
  it("生 hex（緑を含む）を書かない。色は token か rgba()（影）で、引く token は editor-tokens.css の --ed-* だけ", () => {
    expect([...stripped.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0])).toEqual([]);
    expect(stripped).not.toMatch(/\b(?:rgb|hsl)a?\((?!\s*0\s*,)/);
    const tokens = readFileSync(new URL("../../../ui/src/styles/editor-tokens.css", import.meta.url), "utf8");
    const used = [...new Set([...stripped.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]!))];
    expect(used.length).toBeGreaterThan(10);
    for (const name of used) expect(tokens, name).toContain(`\n  ${name}:`);
  });

  it("全セレクタが共通 UI の root の中の .es-gate 配下（@media の中も）。クラスと @keyframes は es-gate 接頭辞", () => {
    const selectors = rules.flatMap((rule) => rule.selectors);
    expect(selectors.length).toBeGreaterThan(40);
    for (const selector of selectors) {
      expect(selector, selector).toMatch(/^:where\(\[data-docs-app-root\]\):where\(\[data-docs-shared-ui\]\) \.es-gate(?![\w-])/);
      for (const match of selector.matchAll(/\.([A-Za-z_][\w-]*)/g)) expect(match[1], selector).toMatch(/^es-gate/);
    }
    root.walkAtRules((rule) => {
      expect(["media", "keyframes"]).toContain(rule.name);
      if (rule.name === "keyframes") expect(rule.params).toMatch(/^es-gate-/);
    });
    expect(css).not.toMatch(/url\(/);
  });

  it("文字は 12px 以上。書体は token から引く", () => {
    const sizes = rules.flatMap((rule) => decls(rule).flatMap((node) => {
      const px = node.prop === "font-size" ? /^([\d.]+)px$/.exec(node.value)?.[1] : node.prop === "font" ? /^\d+ ([\d.]+)px\//.exec(node.value)?.[1] : undefined;
      if (node.prop === "font-size" || node.prop === "font") expect(px, `${rule.selector} { ${node.prop}:${node.value} }`).toBeDefined();
      return px ? [{ selector: rule.selector, px: Number(px) }] : [];
    }));
    expect(sizes.length).toBeGreaterThan(10);
    for (const { selector, px } of sizes) expect(px, selector).toBeGreaterThanOrEqual(12);
    for (const font of [...css.matchAll(/font-family:([^;}]+)/g)].map((m) => m[1])) expect(["var(--ed-font-sans)", "inherit"]).toContain(font);
  });

  it("主ボタンは面と文字をセットで当てる。送っている間は面を替えない（文字も薄めない）", () => {
    expect(bodyOf(".es-gate .es-gate-btn--primary")).toBe("background:var(--ed-primary-bg);color:var(--ed-primary-ink)");
    for (const rule of rules.filter((item) => item.selector.includes(".es-gate-btn") && item.selector.includes(":hover"))) {
      for (const selector of rule.selectors) expect(selector).toContain(':hover:not([aria-disabled="true"])');
    }
    expect(bodyOf('.es-gate .es-gate-btn[aria-disabled="true"]')).toBe("cursor:progress");
  });

  it("高さは置いた場所に従い、中でスクロールする。カードは幅 420px まで。動きを減らす設定では点を動かさない", () => {
    expect(bodyOf(".es-gate")).toContain("height:100%;overflow:auto");
    expect(bodyOf(".es-gate .es-gate-card")).toContain("width:min(100%,420px)");
    expect(stripped).not.toMatch(/100vh|100vw|100dvh|position:fixed/);
    const still = rules.find((rule) => rule.parent?.type === "atrule" && (rule.parent as AtRule).params === "(prefers-reduced-motion:reduce)");
    expect(still?.toString()).toContain(".es-gate-marks--moving i{animation:none}");
  });
});
