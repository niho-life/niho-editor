// @vitest-environment jsdom
import { Editor, type JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshBlocks } from "niho-docs-ui/page/refresh-blocks";
import { replaceBlocks } from "./doc";
import { buildPageExtensions } from "./page-extensions";

let editor: Editor | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

const p = (text: string): JSONContent => ({ type: "paragraph", content: text === "" ? [] : [{ type: "text", text }] });
const h = (text: string): JSONContent => ({ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text }] });
const bold = (text: string): JSONContent => ({ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "bold" }] }] });
const task = (text: string, checked = false, ...inner: JSONContent[]): JSONContent => ({ type: "taskItem", attrs: { checked }, content: [p(text), ...inner] });
const tasks = (...items: JSONContent[]): JSONContent => ({ type: "taskList", content: items });
const bullets = (...items: JSONContent[]): JSONContent => ({ type: "bulletList", content: items });
const item = (text: string, ...inner: JSONContent[]): JSONContent => ({ type: "listItem", content: [p(text), ...inner] });

function open(content: JSONContent[], onUpdate?: () => void): Editor {
  const host = document.createElement("div");
  document.body.append(host);
  editor = new Editor({ element: host, extensions: buildPageExtensions(), content: { type: "doc", content }, ...(onUpdate ? { onUpdate } : {}) });
  return editor;
}

/** 本文の中の文字列 `needle` の後ろにカーソルを置く。 */
function cursorAfter(target: Editor, needle: string): void {
  let at = -1;
  target.state.doc.descendants((node, pos) => {
    const index = node.isText ? (node.text ?? "").indexOf(needle) : -1;
    if (at < 0 && index >= 0) at = pos + index + needle.length;
  });
  if (at < 0) throw new Error(`not found: ${needle}`);
  target.view.dispatch(target.state.tr.setSelection(TextSelection.create(target.state.doc, at)));
}

/** カーソルの前の、同じ段落の文字。 */
const beforeCursor = (target: Editor) => target.state.selection.$from.parent.textBetween(0, target.state.selection.$from.parentOffset);
/** 本文を丸ごと差し替えたときの中身（一覧の下の空の段落など、エディタが足すものも含めて同じになるはず）。 */
function replaced(content: JSONContent[]): JSONContent {
  const target = new Editor({ extensions: buildPageExtensions(), content: { type: "doc", content: [p("前")] } });
  expect(replaceBlocks(target, content)).toBe(true);
  const json = target.getJSON();
  target.destroy();
  return json;
}

describe("refreshBlocks", () => {
  it("adds an item written elsewhere, keeps the cursor in the untouched item, and does not look like an input", () => {
    const onUpdate = vi.fn();
    const target = open([h("やること"), tasks(task("歯医者に電話"), task("見積もりを送る"))], onUpdate);
    cursorAfter(target, "歯医者");
    onUpdate.mockClear();
    const next = [h("12/24 やること"), tasks(task("歯医者に電話"), task("見積もりを送る", true), task("牛乳を買う"))];
    expect(refreshBlocks(target, next)).toBe(true);
    expect(target.getJSON()).toEqual(replaced(next));
    expect(beforeCursor(target)).toBe("歯医者");
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("keeps the cursor in an item that was only checked, moved down, or sits between two edits", () => {
    const target = open([h("今日"), tasks(task("歯医者に電話"), task("見積もりを送る"), task("洗濯")), p("メモ")]);
    cursorAfter(target, "見積もり");
    expect(refreshBlocks(target, [h("明日"), p("AI が足した"), tasks(task("歯医者に電話", true), task("見積もりを送る", true), task("洗濯をする")), p("メモ")])).toBe(true);
    expect(beforeCursor(target)).toBe("見積もり");
    expect(refreshBlocks(target, [h("明日"), tasks(task("牛乳を買う"), task("見積もりを送る", true)), p("メモ")])).toBe(true);
    expect(beforeCursor(target)).toBe("見積もり");
  });

  it("keeps the cursor on the empty line under a list when an item is added to the list", () => {
    const target = open([tasks(task("歯医者に電話")), p("")]);
    target.commands.focus("end");
    expect(target.state.selection.$from.parent.type.name).toBe("paragraph");
    expect(refreshBlocks(target, [tasks(task("歯医者に電話"), task("牛乳を買う"))])).toBe(true);
    expect(target.state.selection.$from.depth).toBe(1);
    expect(target.state.selection.from).toBe(target.state.doc.content.size - 1);
    expect(target.getJSON()).toEqual(replaced([tasks(task("歯医者に電話"), task("牛乳を買う"))]));
  });

  it("keeps the undo of one's own earlier typing, and never undoes what was written elsewhere", () => {
    const target = open([p("一つ目"), p("二つ目")]);
    cursorAfter(target, "一つ目");
    target.commands.insertContent("を直した");
    expect(refreshBlocks(target, [p("一つ目を直した"), p("二つ目"), p("AI が足した")])).toBe(true);
    target.commands.undo();
    expect(target.getText({ blockSeparator: "|" })).toBe("一つ目|二つ目|AI が足した");
    target.commands.undo();
    expect(target.getText({ blockSeparator: "|" })).toBe("一つ目|二つ目|AI が足した");
  });

  it("does nothing when the body is the same, and refuses a body this schema cannot read", () => {
    const target = open([p("同じ")]);
    const before = target.state;
    expect(refreshBlocks(target, [p("同じ")])).toBe(true);
    expect(target.state).toBe(before);
    expect(refreshBlocks(target, [{ type: "unknownBlock" }])).toBe(false);
    expect(target.getText()).toBe("同じ");
  });

  it("ends up exactly at the new body for every pair of shapes (nesting, marks, repeats, empty)", () => {
    const shapes: JSONContent[][] = [
      [],
      [p("")],
      [p("ああああ")],
      [p("ああ")],
      [p("ああああ"), p("ああああ")],
      [bold("ああああ")],
      [h("ああああ"), p("本文")],
      [bullets(item("一"), item("二"))],
      [bullets(item("一", bullets(item("二"))))],
      [bullets(item("一", bullets(item("二"), item("三"))), item("四"))],
      [tasks(task("一"), task("二"))],
      [tasks(task("一", true), task("二"))],
      [tasks(task("一", false, tasks(task("二"))))],
      [p("前"), { type: "blockquote", content: [p("引用"), p("二行目")] }, p("後")],
      [p("前"), p("引用"), p("二行目"), p("後")],
      [{ type: "horizontalRule" }, p("後")],
      [{ type: "codeBlock", content: [{ type: "text", text: "a\nb" }] }],
    ];
    const target = open([p("前")]);
    const expected = shapes.map(replaced);
    for (const [from, a] of shapes.entries()) {
      for (const [to, b] of shapes.entries()) {
        replaceBlocks(target, a);
        expect(refreshBlocks(target, b), `${from} → ${to}`).toBe(true);
        expect(target.getJSON(), `${from} → ${to}`).toEqual(expected[to]);
      }
    }
  });
});
