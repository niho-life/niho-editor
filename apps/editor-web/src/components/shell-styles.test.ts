import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const srcRoot = path.resolve(import.meta.dirname, "..");
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
const importsCss = (source: string, file: string) => source.includes(`import "${file}";`);

describe("shell.css を読む画面", () => {
  // shell.css の色・書体は editor-tokens.css の --ed-* だけを引く。片方だけ読むと、主ボタンの面や枠線が何も出ない（ログインと CLI の接続で起きた）
  it("shell.css を読むファイルは、色の token（editor-tokens.css）も自分で読む", () => {
    const users = walk(srcRoot)
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .map((file) => ({ name: path.relative(srcRoot, file), source: readFileSync(file, "utf8") }))
      .filter(({ source }) => importsCss(source, "niho-docs-ui/styles/shell.css"));
    expect(users.map(({ name }) => name)).toEqual(expect.arrayContaining(["components/LoginView.tsx", "components/CliConnectView.tsx"]));
    for (const { name, source } of users) expect(importsCss(source, "niho-ui/styles/editor-tokens.css"), name).toBe(true);
  });
});
