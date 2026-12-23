import { MARKS } from "niho-docs-ui/shell/marks";
import { describe, expect, it } from "vitest";
import { autoFormResponse } from "./auto-form";

function nonce(response: Response): string {
  const value = /script-src 'nonce-([^']+)'/.exec(response.headers.get("content-security-policy") ?? "")?.[1];
  if (!value) throw new Error("nonce missing");
  return value;
}

describe("standalone auth auto-form", () => {
  it("uses a fresh document nonce, strict CSP, origin referrer, and escaped form values", async () => {
    const make = () => autoFormResponse({
      target: "https://target.example.invalid/auth/callback",
      formAction: "https://target.example.invalid",
      fields: { code: `A&\"<>'` },
      title: `移動&\"<>'`,
      marks: ["editor", "niho"],
      message: "移動しています。",
      submitLabel: "続ける",
    });
    const first = make();
    const second = make();
    expect(nonce(first)).not.toBe(nonce(second));
    const html = await first.text();
    expect(html).toContain("value=\"A&amp;&quot;&lt;&gt;&#39;\"");
    expect(html).toContain("<script nonce=\"");
    expect(html).toContain("document.getElementById(\"auth-form\").submit();");
    expect(first.headers.get("content-security-policy")).toBe(
      `default-src 'none'; script-src 'nonce-${nonce(first)}'; style-src 'nonce-${nonce(first)}'; form-action https://target.example.invalid; base-uri 'none'; frame-ancestors 'none'; object-src 'none'`,
    );
    expect(first.headers.get("referrer-policy")).toBe("origin");
    expect(first.headers.get("cache-control")).toBe("no-store");
  });

  it("draws both marks inline and loads nothing (no style attribute, image, or outside file that the CSP would drop)", async () => {
    const response = autoFormResponse({
      target: "https://target.example.invalid/start",
      formAction: "https://target.example.invalid",
      fields: {},
      title: "合成の移動",
      marks: ["niho", "editor"],
      message: "合成の移動の文",
      submitLabel: "続ける",
    });
    const html = await response.text();
    expect(html).toContain(`<style nonce="${nonce(response)}">`);
    expect(html).toContain('<p role="status">合成の移動の文</p>');
    const viewBoxes = [...html.matchAll(/<svg viewBox="([^"]+)">/g)].map((match) => match[1]);
    expect(viewBoxes).toEqual([MARKS.niho.viewBox, MARKS.editor.viewBox]);
    for (const { d } of [...MARKS.niho.paths, ...MARKS.editor.paths]) expect(html).toContain(`d="${d}"`);
    expect(html).not.toMatch(/ style=|<img|<link|url\(|@import|undefined/);
  });

  it("shows the button by CSS alone after a while, so a page whose script did not run can still go on", async () => {
    const html = await autoFormResponse({
      target: "https://target.example.invalid/start", formAction: "https://target.example.invalid", fields: {},
      title: "合成", marks: ["editor", "niho"], message: "合成", submitLabel: "続ける",
    }).text();
    const style = /<style nonce="[^"]+">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
    expect(style).toMatch(/\nmain\{[^}]*visibility:hidden;animation:show 1ms \.3s forwards\}/);
    expect(style).toMatch(/\nbutton\{[^}]*visibility:hidden;animation:show 1ms 4s forwards\}/);
    expect(style).toContain("@keyframes show{to{visibility:visible}}");
    // 動きを減らす設定で止めるのは点だけ（見せる・隠すは残す。止めると何も出ない）
    expect(style).toContain("@media(prefers-reduced-motion:reduce){.dots i{animation:none}}");
    expect(html).toContain('<button type="submit">続ける</button>');
  });
});
