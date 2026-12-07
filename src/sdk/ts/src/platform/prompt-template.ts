/**
 * The `{{name}}` variables of a prompt (protocol/agent-config/v1). The platform previews a prompt
 * by the same rule, and `agent-config-vectors.json` pins it for both.
 */

/** `{{name}}` with optional spaces inside the braces; a name is a letter or `_`, then word characters. */
const VARIABLE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** A prompt text with its variables filled, and the variables that had no value. */
export interface RenderedPrompt {
  readonly text: string;
  /** Each variable without a value, one time, in the order it first appears. */
  readonly missing: string[];
}

/** Each variable of `text`, one time, in the order it first appears. */
export function promptVariables(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(VARIABLE)) seen.add(match[1] as string);
  return [...seen];
}

/**
 * `text` with each variable that has a value replaced by the value as it is: a value is never
 * read as a template again, and `$&` stays literal. A variable without a value (no own key, or
 * `undefined`) stays as written and is listed in `missing`. Values with no variable are ignored.
 */
export function renderPrompt(
  text: string,
  values: Readonly<Record<string, string | undefined>>,
): RenderedPrompt {
  const missing = new Set<string>();
  const rendered = text.replace(VARIABLE, (whole, name: string) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (value !== undefined) return value;
    missing.add(name);
    return whole;
  });
  return { text: rendered, missing: [...missing] };
}
