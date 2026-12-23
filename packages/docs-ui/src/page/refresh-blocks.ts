import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { PRESERVE_AI_MARKS_META } from "./ai-mark";
import { docFromBlocks } from "./doc";

/** 並びの突き合わせで比べる組の上限（超えたら、間をまとめて差し替える）。 */
const MAX_PAIRS = 250_000;

/** 変わったところ（前の並びの [from, to) を、後の並びの [nextFrom, nextTo) にする）。 */
type Gap = { from: number; to: number; nextFrom: number; nextTo: number };

/** 子の並びを、同じものどうしで突き合わせ（最長共通部分列）、合わない間だけを返す。 */
function gapsOf(before: ProseMirrorNode, after: ProseMirrorNode): Gap[] {
  let head = 0;
  const shared = Math.min(before.childCount, after.childCount);
  while (head < shared && before.child(head).eq(after.child(head))) head++;
  let tail = 0;
  while (tail < shared - head && before.child(before.childCount - 1 - tail).eq(after.child(after.childCount - 1 - tail))) tail++;
  const rows = before.childCount - tail - head;
  const cols = after.childCount - tail - head;
  if (rows === 0 && cols === 0) return [];
  const whole: Gap = { from: head, to: head + rows, nextFrom: head, nextTo: head + cols };
  if (rows === 0 || cols === 0 || rows * cols > MAX_PAIRS) return [whole];
  const same = (row: number, col: number) => before.child(head + row).eq(after.child(head + col));
  const width = cols + 1;
  const lengths = new Uint32Array((rows + 1) * width);
  for (let row = rows - 1; row >= 0; row--) {
    for (let col = cols - 1; col >= 0; col--) {
      lengths[row * width + col] = same(row, col) ? lengths[(row + 1) * width + col + 1]! + 1 : Math.max(lengths[(row + 1) * width + col]!, lengths[row * width + col + 1]!);
    }
  }
  const gaps: Gap[] = [];
  let open: Gap | null = null;
  let row = 0;
  let col = 0;
  while (row < rows || col < cols) {
    if (row < rows && col < cols && same(row, col)) {
      open = null;
      row++;
      col++;
      continue;
    }
    if (!open) gaps.push((open = { from: head + row, to: head + row, nextFrom: head + col, nextTo: head + col }));
    if (col >= cols || (row < rows && lengths[(row + 1) * width + col]! >= lengths[row * width + col + 1]!)) open.to = head + ++row;
    else open.nextTo = head + ++col;
  }
  return gaps;
}

/** before の中身（start から始まる）を after の中身にする。後ろから直すので、前の位置はずれない。 */
function patch(tr: Transaction, before: ProseMirrorNode, after: ProseMirrorNode, start: number): void {
  if (before.inlineContent && after.inlineContent) {
    const from = before.content.findDiffStart(after.content);
    const end = before.content.findDiffEnd(after.content);
    if (from === null || end === null) return;
    // 同じ文字が続くと、前から見た違いと後ろから見た違いが重なる
    const overlap = Math.max(0, from - Math.min(end.a, end.b));
    tr.replace(start + from, start + end.a + overlap, after.slice(from, end.b + overlap));
    return;
  }
  const offsets: number[] = [];
  before.forEach((_child, offset) => offsets.push(start + offset));
  offsets.push(start + before.content.size);
  /** 種類が同じ段落・項目は、中だけを直す（チェックの印や見出しの段だけの違いも、中のカーソルを残す）。 */
  const pairable = (from: number, to: number) => before.child(from).type === after.child(to).type && !before.child(from).isLeaf;
  const patchChild = (from: number, to: number) => {
    const a = before.child(from);
    const b = after.child(to);
    patch(tr, a, b, offsets[from]! + 1);
    if (!a.sameMarkup(b)) tr.setNodeMarkup(offsets[from]!, undefined, b.attrs, b.marks);
  };
  for (const gap of gapsOf(before, after).reverse()) {
    let { from, to, nextFrom, nextTo } = gap;
    while (from < to && nextFrom < nextTo && pairable(from, nextFrom)) {
      from++;
      nextFrom++;
    }
    while (to > from && nextTo > nextFrom && pairable(to - 1, nextTo - 1)) {
      to--;
      nextTo--;
    }
    for (let index = gap.to - 1; index >= to; index--) patchChild(index, index - to + nextTo);
    if (from < to || nextFrom < nextTo) {
      const nodes: ProseMirrorNode[] = [];
      for (let index = nextFrom; index < nextTo; index++) nodes.push(after.child(index));
      tr.replaceWith(offsets[from]!, offsets[to]!, nodes);
    }
    for (let index = from - 1; index >= gap.from; index--) patchChild(index, index - gap.from + gap.nextFrom);
  }
}

/** 今の本文を next にする transaction。変わったところだけを直し、結果が next と違ってしまうときは丸ごと差し替える。 */
function changesTo(editor: Editor, next: ProseMirrorNode): Transaction {
  const { state } = editor;
  try {
    const tr = state.tr;
    patch(tr, state.doc, next, 0);
    if (tr.doc.eq(next)) return tr;
  } catch {
    // 途中の形が schema に合わない。下で丸ごと差し替える
  }
  return state.tr.replaceWith(0, state.doc.content.size, next.content);
}

/**
 * 外で書き換わった本文を、開いている画面に載せる。replaceBlocks（doc.ts）と違い、変わった段落・項目だけを直すので、
 * カーソル・選択・スクロールの位置と、自分の前の入力の Undo が残る。今の schema で読めなければ載せずに false。
 * 自動保存・下書き（onUpdate）は起こさず、載せたこと自体は Undo の対象にしない。`ai` の印は剥がさない。
 */
export function refreshBlocks(editor: Editor, blocks: unknown[]): boolean {
  const { doc } = editor.state;
  let next: ProseMirrorNode;
  try {
    next = editor.schema.nodeFromJSON(docFromBlocks(blocks));
    next.check();
  } catch {
    return false;
  }
  // 末尾が一覧や表のとき、エディタは続きを書く空の段落を足して見せる（保存した本文には無い）。消して足し直すとカーソルが
  // 前の項目へ飛ぶので、残したまま比べる
  const last = doc.lastChild;
  if (last?.type.name === "paragraph" && last.content.size === 0 && next.lastChild?.type.name !== "paragraph") {
    next = next.copy(next.content.addToEnd(last));
  }
  if (doc.eq(next)) return true;
  editor.view.dispatch(changesTo(editor, next).setMeta("addToHistory", false).setMeta(PRESERVE_AI_MARKS_META, true).setMeta("preventUpdate", true));
  return true;
}
