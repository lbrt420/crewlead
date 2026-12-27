// The one client for every checker provider: plain HTTPS requests in the
// OpenAI chat completions shape. It sends text and reads text. No tools and no
// function calling are ever offered, so the model on the other side can do
// nothing but answer.

import { asList, dig, isNumber, isRecord, isString } from "../lib/guards.mts";
import type { ResolvedProvider } from "./keys.mts";

export type Fetch = typeof fetch;

export type ProviderFailure = "auth" | "http" | "timeout" | "stopped" | "network" | "bad_answer";

/** A failed call. The message is already safe to show: no key, no raw body. */
export class ProviderError extends Error {
  kind: ProviderFailure;
  status: number | null;
  constructor(kind: ProviderFailure, message: string, status: number | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

const BODY_MAX = 2 * 1024 * 1024;
const SHOWN_MAX = 240;

/**
 * What a provider said, made safe to show and to store. Error bodies sometimes
 * echo the key or a part of it, so the key, anything that shares its ends, any
 * bearer token and any masked key are taken out.
 */
export function scrubSecrets(text: string, key: string): string {
  let out = text;
  if (key) {
    out = out.split(key).join("[key]");
    if (key.length >= 16) {
      const head = key.slice(0, 8);
      const tail = key.slice(-8);
      out = out.replace(/[\x21-\x7e]+/g, (word) => (word.includes(head) || word.includes(tail) ? "[key]" : word));
    }
  }
  return out
    .replace(/Bearer\s+[\x21-\x7e]+/gi, "Bearer [key]")
    // A key some providers print half hidden: "sk-ab****yz".
    .replace(/[\w-]*\*{3,}[\w-]*/g, "[key]")
    .replace(/\b(sk|key|pk|api)[-_][A-Za-z0-9_-]{12,}/g, "[key]")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SHOWN_MAX);
}

// The provider's own words about an error, when its body has the usual shape.
function errorWords(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    const message = dig(parsed, "error", "message") ?? dig(parsed, "message") ?? dig(parsed, "error");
    if (isString(message)) return message;
  } catch {
    // Not JSON: an HTML error page says nothing an owner can use.
    return "";
  }
  return "";
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > BODY_MAX) {
      await reader.cancel().catch(() => {});
      throw new ProviderError("bad_answer", "The provider's answer was larger than 2 MB, so it was not read.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface CallOptions {
  fetch?: Fetch;
  // Aborts with the run: a stop, or a passed time limit.
  signal?: AbortSignal;
  timeoutMs: number;
}

async function call(provider: ResolvedProvider, path: string, body: unknown, o: CallOptions): Promise<{ status: number; text: string }> {
  const doFetch = o.fetch ?? fetch;
  const timeout = AbortSignal.timeout(o.timeoutMs);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  try {
    const res = await doFetch(`${provider.baseUrl}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(provider.key ? { authorization: `Bearer ${provider.key}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // An API does not redirect. Following one could carry the key elsewhere.
      redirect: "error",
      signal,
    });
    return { status: res.status, text: await readCapped(res) };
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (o.signal?.aborted) throw new ProviderError("stopped", "The check was stopped before the provider answered.");
    if (timeout.aborted) throw new ProviderError("timeout", `${provider.name} did not answer within ${Math.round(o.timeoutMs / 1000)} seconds.`);
    // The cause can quote the request, so only its kind is kept.
    const code = dig(err, "cause", "code");
    throw new ProviderError("network", `Could not reach ${provider.name}${isString(code) ? ` (${code})` : ""}. Check the address and the connection.`);
  }
}

function refusal(provider: ResolvedProvider, status: number, body: string): ProviderError {
  const said = scrubSecrets(errorWords(body), provider.key);
  const tail = said ? ` It said: ${said}` : "";
  if (status === 401 || status === 403) return new ProviderError("auth", `${provider.name} refused the API key (${status}).${tail}`, status);
  if (status === 404) return new ProviderError("http", `${provider.name} does not know this address or model (404).${tail}`, status);
  if (status === 429) return new ProviderError("http", `${provider.name} is rate limiting this key, or it is out of credit (429).${tail}`, status);
  return new ProviderError("http", `${provider.name} answered with an error (${status}).${tail}`, status);
}

export interface ChatAnswer {
  text: string;
  tokens: { input: number; output: number } | null;
}

/**
 * One question, one answer. Temperature 0 and JSON mode are asked for where
 * they fit; a provider or model that refuses one of the two with a 400 gets
 * the same request once more without it.
 */
export async function chat(provider: ResolvedProvider, o: CallOptions & { model: string; system: string; user: string; maxTokens?: number }): Promise<ChatAnswer> {
  const extras: Record<string, unknown> = { temperature: 0, ...(provider.jsonMode ? { response_format: { type: "json_object" } } : {}) };
  for (;;) {
    const body = {
      model: o.model,
      messages: [
        { role: "system", content: o.system },
        { role: "user", content: o.user },
      ],
      stream: false,
      ...(o.maxTokens ? { max_tokens: o.maxTokens } : {}),
      ...extras,
    };
    const { status, text } = await call(provider, "/chat/completions", body, o);
    if (status === 400) {
      const said = errorWords(text).toLowerCase();
      const unwanted = Object.keys(extras).find((name) => said.includes(name));
      if (unwanted) {
        delete extras[unwanted];
        continue;
      }
    }
    if (status < 200 || status > 299) throw refusal(provider, status, text);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProviderError("bad_answer", `${provider.name} did not answer in the chat completions format. Check the base URL.`);
    }
    const content = dig(asList(dig(parsed, "choices"))[0], "message", "content");
    if (!isString(content)) throw new ProviderError("bad_answer", `${provider.name} answered without any text.`);
    const usage = dig(parsed, "usage");
    const input = isRecord(usage) ? usage.prompt_tokens : null;
    const output = isRecord(usage) ? usage.completion_tokens : null;
    return { text: content, tokens: isNumber(input) && isNumber(output) ? { input, output } : null };
  }
}

/** Proves a key with the cheapest call the provider has. Returns a line for the owner. */
export async function testProvider(provider: ResolvedProvider, o: CallOptions & { model?: string }): Promise<string> {
  if (provider.test === "chat") {
    const model = o.model ?? provider.models[0];
    if (!model) throw new ProviderError("http", "There is no model to try the key with.");
    await chat(provider, { ...o, model, system: "Answer with the one word: ok", user: "ok", maxTokens: 1 });
    return `The key works. ${model} answered.`;
  }
  const { status, text } = await call(provider, provider.test === "key" ? "/key" : "/models", undefined, o);
  if (status < 200 || status > 299) throw refusal(provider, status, text);
  if (provider.test === "key") return "The key works.";
  let count = 0;
  try {
    count = asList(dig(JSON.parse(text), "data")).length;
  } catch {
    throw new ProviderError("bad_answer", `${provider.name} did not answer with a list of models. Check the base URL.`);
  }
  return provider.key ? `The key works. ${count} ${count === 1 ? "model" : "models"} listed.` : `The address answers. ${count} ${count === 1 ? "model" : "models"} listed.`;
}
