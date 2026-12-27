// The independent check of one run: builds what is sent, asks the other
// provider's model, reads the answer. It runs in the run process on this
// computer. It always comes back with a result, and every way it can go wrong
// is a result that holds the push: a check that could not check is not a pass.

import { errorText } from "../lib/guards.mts";
import type { CheckResult, WorkflowStep } from "../types.mts";
import { parseAnswer } from "./answer.mts";
import { chat, ProviderError, type Fetch } from "./client.mts";
import { buildInput, type Changes } from "./input.mts";
import type { ResolvedProvider } from "./keys.mts";
import { providerName } from "./providers.mts";

export interface CheckJob {
  step: Pick<WorkflowStep, "provider" | "model" | "instructions">;
  // The fixed instructions of the checker (prompts/check-prompt.md).
  system: string;
  issueId: string;
  title: string;
  issue: string;
  plan: string | null;
  summaries: { step: string; text: string }[];
  // The commits the host recorded: where the run started, and where its branch ended.
  baseSha: string | null | undefined;
  headSha: string | null | undefined;
  maxDiffBytes: number;
  totalMs: number;
  // Aborts with the run: a stop from the dashboard, or a passed time limit.
  signal?: AbortSignal;
  isSensitive(path: string): boolean;
  resolve(provider: unknown): Promise<ResolvedProvider | null>;
  readChanges(base: string, tip: string): Promise<Changes>;
  fetch?: Fetch;
  now?: () => number;
  marker?: string;
}

// A second try only starts when there is time for an answer.
const RETRY_MIN_MS = 10_000;
const RETRY_NOTE = "\n\nYour last answer was not one JSON object in the asked shape. Answer again with the JSON object only.";

export async function runCheck(job: CheckJob): Promise<CheckResult> {
  const now = job.now ?? Date.now;
  const started = now();
  const result: CheckResult = {
    provider: job.step.provider ?? "",
    providerName: providerName(job.step.provider),
    model: job.step.model,
    sha: job.headSha ?? null,
    status: "failed",
    complete: false,
    error: null,
    summary: null,
    findings: [],
    leftOut: [],
    tokens: null,
    ms: 0,
    at: new Date(started).toISOString(),
  };
  const end = (patch: Partial<CheckResult>): CheckResult => ({ ...result, ...patch, ms: Math.max(0, now() - started) });
  const failed = (error: string) => end({ status: "failed", error });

  let provider: ResolvedProvider | null;
  try {
    provider = await job.resolve(job.step.provider);
  } catch (err) {
    return failed(`The saved keys could not be read. ${errorText(err)}`);
  }
  if (!provider) return failed(`${result.providerName} has no API key saved. Add one in Settings, under Checker models.`);
  result.providerName = provider.name;
  if (!job.baseSha || !job.headSha) return failed("The run recorded no base or head commit, so there is no change to read.");

  let input;
  try {
    input = await buildInput({ ...job, instructions: job.step.instructions, changes: await job.readChanges(job.baseSha, job.headSha) });
  } catch (err) {
    return failed(`The change could not be read from git. ${errorText(err).split("\n")[0].slice(0, 200)}`);
  }
  result.leftOut = input.leftOut;
  result.complete = input.complete;

  const deadline = started + job.totalMs;
  const overall = AbortSignal.timeout(job.totalMs);
  const signal = job.signal ? AbortSignal.any([job.signal, overall]) : overall;
  let tokens = null as CheckResult["tokens"];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const left = deadline - now();
    if (overall.aborted || left < (attempt === 1 ? 1000 : Math.min(RETRY_MIN_MS, job.totalMs / 4))) {
      return end({ tokens, status: "failed", error: attempt === 1 ? `${provider.name} did not answer within ${Math.round(job.totalMs / 1000)} seconds.` : `${provider.name} answered with something other than the JSON that was asked for, and no time was left to ask again.` });
    }
    let answer;
    try {
      answer = await chat(provider, {
        model: job.step.model,
        system: job.system,
        user: attempt === 1 ? input.text : input.text + RETRY_NOTE,
        timeoutMs: Math.max(1000, left),
        signal,
        fetch: job.fetch,
      });
    } catch (err) {
      const stoppedByTime = overall.aborted && !job.signal?.aborted;
      if (stoppedByTime) return end({ tokens, status: "failed", error: `${provider.name} did not answer within ${Math.round(job.totalMs / 1000)} seconds.` });
      // The client's own messages are made for the owner. Anything else could quote the request.
      return end({ tokens, status: "failed", error: err instanceof ProviderError ? err.message : `The request to ${provider.name} failed.` });
    }
    if (answer.tokens) tokens = { input: (tokens?.input ?? 0) + answer.tokens.input, output: (tokens?.output ?? 0) + answer.tokens.output };
    const parsed = parseAnswer(answer.text, input.paths);
    if (!parsed) continue;
    const more = parsed.dropped ? [`The model listed ${parsed.dropped} more findings than are kept.`] : [];
    return end({ tokens, status: parsed.verdict, summary: parsed.summary || null, findings: parsed.findings, leftOut: [...input.leftOut, ...more] });
  }
  return end({ tokens, status: "failed", error: `${provider.name} answered twice with something other than the JSON that was asked for.` });
}
