import { randomBytes } from "node:crypto";
import { MARKS, type MarkName } from "niho-docs-ui/shell/marks";

type AutoFormOptions = {
  readonly target: string;
  readonly fields: Readonly<Record<string, string>>;
  /** 同一 origin への relay だけ `'self'`。cross-origin start は固定の送信先 origin。 */
  readonly formAction: string;
  readonly title: string;
  /** いまの場所 → 移る先の絵。 */
  readonly marks: readonly [MarkName, MarkName];
  readonly message: string;
  readonly submitLabel: string;
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

/** 絵（値は niho-docs-ui の marks.ts の固定値だけ）。CSP で外の画像を読めないので、その場に描く。 */
function markSvg(name: MarkName): string {
  const { viewBox, paths } = MARKS[name];
  const shapes = paths.map(({ d, fill, stroke, strokeWidth, transform }) => {
    const paint = stroke ? `fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"` : `fill="${fill}"`;
    return `<path d="${d}" ${paint}${transform ? ` transform="${transform}"` : ""}/>`;
  }).join("");
  return `<span class="mark${name === "niho" ? " white" : ""}"><svg viewBox="${viewBox}">${shapes}</svg></span>`;
}

/**
 * 見た目は niho-docs-ui/styles/gate.css の「移動しています」と同じ（この HTML は CSS のファイルを読めないので、使う分だけを写す）。
 * - `:root` の値は niho-ui の editor-tokens.css / tokens.css の値そのもの（gate-standalone.test.ts が照らす）。
 * - ふつうは一瞬で移るので、ちらつかないよう中身は 0.3 秒後に、押すボタンは移れなかったときのために 4 秒後に見せる。
 *   script に頼らない（JavaScript が動かなくてもボタンが出る）。
 */
const STYLE = `:root{--ed-shell:#fcfaf5;--ed-white:#fff;--ed-sand-2:#f5f3ee;--ed-line-2:#e7e7e2;--ed-ink-sub:#54544d;--ed-leaf:#B2D67C;--ed-accent-ink:#56751e;--ed-primary-bg:linear-gradient(140deg, #7DBA3A 0%, #63A109 100%);--ed-primary-bg-hover:linear-gradient(140deg, #74B033 0%, #5C9508 100%);--ed-primary-ink:#FFFFFF}
@font-face{font-family:"NIHO Sans";font-weight:100 500;src:local("Hiragino Maru Gothic ProN W4"),local("HiraMaruProN-W4")}
@font-face{font-family:"NIHO Sans";font-weight:600 700;src:local("Hiragino Sans W6"),local("HiraginoSans-W6")}
*{box-sizing:border-box}
body{display:flex;min-height:100vh;margin:0;padding:16px;background:var(--ed-shell);color:var(--ed-ink-sub);font:15px/1.7 "NIHO Sans","Hiragino Maru Gothic ProN","Hiragino Sans","Yu Gothic",system-ui,sans-serif}
main{width:min(100%,420px);margin:auto;padding:28px 20px;text-align:center;visibility:hidden;animation:show 1ms .3s forwards}
.marks{display:flex;align-items:center;justify-content:center;gap:12px}
.mark{flex:none;overflow:hidden;width:64px;height:64px;border-radius:16px;background:linear-gradient(var(--ed-shell),var(--ed-sand-2));box-shadow:0 0 0 1px var(--ed-line-2),0 1px 3px rgba(0,0,0,.08)}
.white{background:var(--ed-white)}
.mark svg{display:block;width:100%;height:100%}
.dots{display:flex;gap:5px}
.dots i{width:5px;height:5px;border-radius:50%;background:var(--ed-leaf);animation:dot 1.2s infinite ease-in-out}
.dots i:nth-child(2){animation-delay:.16s}
.dots i:nth-child(3){animation-delay:.32s}
p{margin:8px 0 0}
button{width:100%;min-height:48px;margin-top:24px;padding:0 18px;border:0;border-radius:999px;background:var(--ed-primary-bg);color:var(--ed-primary-ink);font:inherit;font-weight:600;cursor:pointer;visibility:hidden;animation:show 1ms 4s forwards}
button:hover{background:var(--ed-primary-bg-hover)}
button:focus-visible{outline:2px solid var(--ed-accent-ink);outline-offset:2px}
@keyframes show{to{visibility:visible}}
@keyframes dot{0%,70%,100%{opacity:.3;transform:none}35%{opacity:1;transform:translateY(-3px)}}
@media(prefers-reduced-motion:reduce){.dots i{animation:none}}`;

/**
 * 認証情報を URL に置かず、固定の信頼済み送信先へ一度だけ POST する独立 HTML。
 * nonce は要求 header や provider の注入値を使わず、この文書専用に生成する（script と style の両方に同じものを付ける）。
 */
export function autoFormResponse(options: AutoFormOptions): Response {
  const nonce = randomBytes(18).toString("base64url");
  const inputs = Object.entries(options.fields).map(([name, value]) =>
    `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`,
  ).join("");
  const marks = options.marks.map(markSvg).join('<span class="dots"><i></i><i></i><i></i></span>');
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(options.title)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main><div class="marks" aria-hidden="true">${marks}</div><p role="status">${escapeHtml(options.message)}</p><form id="auth-form" method="post" action="${escapeHtml(options.target)}">${inputs}<button type="submit">${escapeHtml(options.submitLabel)}</button></form></main><script nonce="${nonce}">document.getElementById("auth-form").submit();</script></body></html>`;
  const contentSecurityPolicy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    `form-action ${options.formAction}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
  return new Response(html, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      "Content-Security-Policy": contentSecurityPolicy,
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "origin",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
