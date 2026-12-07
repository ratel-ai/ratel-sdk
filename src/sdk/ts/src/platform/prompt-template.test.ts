import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { promptVariables, renderPrompt } from "./prompt-template.js";

interface Vectors {
  variables: { text: string; expected: string[] }[];
  render: {
    text: string;
    values: Record<string, string>;
    expected: { text: string; missing: string[] };
  }[];
}

const vectors = JSON.parse(
  readFileSync(
    new URL(
      "../../../../../protocol/agent-config/v1/conformance/agent-config-vectors.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Vectors;

describe("promptVariables (protocol/agent-config/v1 vectors)", () => {
  it.each(vectors.variables)("finds the variables of $text", ({ text, expected }) => {
    expect(promptVariables(text)).toEqual(expected);
  });
});

describe("renderPrompt (protocol/agent-config/v1 vectors)", () => {
  it.each(vectors.render)("renders $text", ({ text, values, expected }) => {
    expect(renderPrompt(text, values)).toEqual(expected);
  });

  it("reads only the own keys of the values", () => {
    expect(renderPrompt("{{constructor}} {{toString}}", {})).toEqual({
      text: "{{constructor}} {{toString}}",
      missing: ["constructor", "toString"],
    });
  });

  it("treats an undefined value as no value", () => {
    const values: Record<string, string | undefined> = { company: undefined };
    expect(renderPrompt("{{company}}", values)).toEqual({
      text: "{{company}}",
      missing: ["company"],
    });
  });
});
