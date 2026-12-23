import { expect, it } from "vitest";
import { cliConfirmationCode } from "./cli-code";

it("matches the code the CLI prints (packages/editor-cli/test uses the same pair)", () => {
  expect(cliConfirmationCode("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")).toBe("28AC-6D07");
});
