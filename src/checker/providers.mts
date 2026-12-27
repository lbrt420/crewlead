// The providers whose models can do the independent check (docs/checker.md).
// All of them speak the OpenAI chat completions API, so one client serves all.
//
// Base URLs and model names were taken from each provider's own API docs on
// 2026-12-27 (the pages are listed in docs/checker.md). Model names change:
// the lists are suggestions, and the owner can type any other name.

export interface Preset {
  id: string;
  name: string;
  // Null only for "custom", whose address the owner enters.
  baseUrl: string | null;
  models: string[];
  // Accepts response_format { type: "json_object" }.
  jsonMode: boolean;
  // The cheap call that proves a key: list the models, read the key's own
  // record, or (where the docs name neither) a one token answer.
  test: "models" | "key" | "chat";
}

export const CUSTOM_ID = "custom";

export const PRESETS: Preset[] = [
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", models: ["gpt-6.2-sol", "gpt-6-luna", "gpt-6.1-terra"], jsonMode: true, test: "models" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", models: ["deepseek-v4-pro", "deepseek-flash"], jsonMode: true, test: "models" },
  // The docs name no endpoint that lists models.
  { id: "glm", name: "Zhipu GLM", baseUrl: "https://api.z.ai/api/paas/v4", models: ["glm-5.4", "glm-5.3", "glm-5.3-flash"], jsonMode: true, test: "chat" },
  // Its OpenAI compatible endpoint documents schema output, not the plain JSON mode.
  { id: "gemini", name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", models: ["gemini-helium", "gemini-3.8-flash"], jsonMode: false, test: "models" },
  { id: "mistral", name: "Mistral", baseUrl: "https://api.mistral.ai/v1", models: ["mistral-large-latest", "mistral-medium-latest"], jsonMode: true, test: "models" },
  { id: "moonshot", name: "Moonshot Kimi", baseUrl: "https://api.moonshot.ai/v1", models: ["kimi-k3.1-pro", "kimi-k3", "kimi-k2.6"], jsonMode: true, test: "models" },
  // Its model list is public, so only the key's own record proves a key.
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", models: ["openai/gpt-5.2", "openai/gpt-4o"], jsonMode: true, test: "key" },
  { id: CUSTOM_ID, name: "Custom", baseUrl: null, models: [], jsonMode: false, test: "models" },
];

export const PROVIDER_IDS = PRESETS.map((p) => p.id);

export const findPreset = (id: unknown): Preset | null => PRESETS.find((p) => p.id === id) ?? null;

export const providerName = (id: unknown): string => findPreset(id)?.name ?? "Unknown provider";

export const URL_MAX = 300;
export const NAME_MAX = 40;
export const KEY_MAX = 512;

/**
 * A custom base URL as it is stored, or why it is refused. https only, but a
 * model server on this computer may speak plain http.
 */
export function cleanBaseUrl(raw: unknown): { url: string } | { problem: string } {
  if (typeof raw !== "string" || !raw.trim()) return { problem: "Enter the base URL of the API, for example https://example.com/v1." };
  const text = raw.trim();
  if (text.length > URL_MAX) return { problem: `Keep the base URL under ${URL_MAX} characters.` };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { problem: "That is not a URL. It should look like https://example.com/v1." };
  }
  if (url.username || url.password) return { problem: "Leave the user name and password out of the URL. The key goes in its own field." };
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    return { problem: "The base URL has to start with https://. Plain http:// is only allowed for localhost and 127.0.0.1." };
  }
  if (url.search || url.hash) return { problem: "Leave everything after ? or # out of the base URL." };
  return { url: `${url.origin}${url.pathname.replace(/\/+$/, "")}` };
}

/** Why this text cannot be an API key, or null. It becomes a request header. */
export function keyProblem(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return "Paste the API key first.";
  const key = raw.trim();
  if (key.length < 8) return "That is too short to be an API key.";
  if (key.length > KEY_MAX) return `An API key is at most ${KEY_MAX} characters.`;
  if (!/^[\x21-\x7e]+$/.test(key)) return "An API key has no spaces and only plain characters. Paste the key alone.";
  return null;
}
