import { EXIT, toCliError, UsageError } from "./errors.js";
import { safe } from "./output.js";
import { platformClient } from "./platform.js";

/** The guides that `ratel guide` prints, and the path of each on the API of Ratel. */
const GUIDES = { evals: "/evals/setup-guide" } as const;

export type GuideName = keyof typeof GUIDES;

/** Where to read on when a server has no guide. */
export const GUIDE_DOCS = {
  evals: "https://github.com/ratel-ai/ratel-sdk/blob/main/src/cli/ts/README.md#ratel-eval",
} as const satisfies Record<GuideName, string>;

/** What `ratel guide --json` prints. */
export type GuideResult =
  | { guide: GuideName; found: true; text: string }
  | { guide: GuideName; found: false; docs: string; message: string };

/**
 * `ratel guide evals`: the steps that set up evals for an agent, as the Ratel of
 * `RATEL_BASE_URL` serves them (the same text as its MCP tool). A server without the guide
 * (an older Ratel, or evals off for the project) gives a link to the docs instead.
 */
export async function guide(
  name: string | undefined,
  env: Record<string, string | undefined>,
): Promise<GuideResult> {
  if (name === undefined || !Object.hasOwn(GUIDES, name)) {
    throw new UsageError(
      `ratel guide takes the name of a guide: ${Object.keys(GUIDES).join(", ")}.`,
    );
  }
  const key = name as GuideName;
  const text = await platformClient(env).text(GUIDES[key]);
  if (text === null) {
    return {
      guide: key,
      found: false,
      docs: GUIDE_DOCS[key],
      message: `This Ratel has no ${key} setup guide: it is an older version, or evals are off for this project.`,
    };
  }
  return { guide: key, found: true, text };
}

/** What `ratel guide` prints. */
export function guideReport(result: GuideResult): string {
  if (result.found) return safe(result.text).replace(/\n*$/, "\n");
  return `${result.message}\nRead the steps in the docs: ${result.docs}\n`;
}

/** The exit code of a guide: 0 with the text, 3 when Ratel has none (the docs link is printed). */
export function guideExit(result: GuideResult): number {
  return result.found ? EXIT.ok : EXIT.refused;
}

/**
 * The lift skill of the Ratel of `RATEL_BASE_URL` (`ratel-lift`, the recipe that lifts an agent
 * out of its app), for `ratel init` to write; or why it did not come. The client resolves the key
 * and the address as `ratel push` does: without `RATEL_API_KEY` or `RATEL_BASE_URL` nothing is
 * asked. It never throws: init writes its other files either way.
 */
export async function liftSkill(
  env: Record<string, string | undefined>,
): Promise<{ text: string } | { missing: string }> {
  try {
    const text = await platformClient(env).text(`${GUIDES.evals}?skill=ratel-lift`);
    return text === null
      ? { missing: "this Ratel has no lift skill (an older version, or evals are off)" }
      : { text };
  } catch (error) {
    return { missing: toCliError(error).message };
  }
}
