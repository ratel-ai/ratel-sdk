// A decision model as a plain RankFn: what `ratelJevPlugin({ url }).rerank`
// does for a short candidate list, with fetch and no native addon. It has no
// tournament, so the candidates must fit one question of the model.
import { type RankFn, RetrieverError } from "@ratel-ai/sdk";

const MIN_PROBABILITY = 0.01;

export function localRankFn(url: string): RankFn {
  return async (query, candidates, topK) => {
    if (candidates.length < 2) return candidates.map(({ id }) => ({ id, score: 1 }));
    const criteria = Object.fromEntries(candidates.map((c, i) => [`t${i}`, c.text.slice(0, 2000)]));
    const instructions = "Which tool should be called to handle this request?";
    const response = await fetch(`${url}/v1/systemone`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        state: query,
        questions: { tool: { type: "choice", instructions, criteria } },
      }),
      signal: AbortSignal.timeout(15_000),
    }).catch((error: unknown) => {
      throw new RetrieverError(String(error), "Unreachable", { transient: true });
    });
    if (!response.ok) {
      throw new RetrieverError(await response.text(), "Http", {
        transient: response.status >= 500,
        status: response.status,
      });
    }
    const { answers } = (await response.json()) as {
      answers: { tool: { probabilities: Record<string, number> } };
    };
    return candidates
      .map(({ id }, i) => ({ id, score: answers.tool.probabilities[`t${i}`] ?? 0 }))
      .sort((a, b) => b.score - a.score)
      .filter(({ score }, i) => i === 0 || score >= MIN_PROBABILITY)
      .slice(0, topK);
  };
}
