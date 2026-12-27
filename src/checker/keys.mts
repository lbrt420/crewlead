// The API keys of the checker providers, in <config folder>/checker-keys.json.
// Only this computer reads the file (mode 600). A key leaves this module in
// one direction only: `resolve` hands it to the client that calls the
// provider. Nothing here returns a key to a browser, a log or a run file.

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { errorCode, isRecord, isString } from "../lib/guards.mts";
import { cleanBaseUrl, CUSTOM_ID, findPreset, keyProblem, NAME_MAX, PRESETS, type Preset } from "./providers.mts";

export const KEYS_FILE = "checker-keys.json";

export class CheckerError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface Custom {
  name: string;
  baseUrl: string;
}

interface Stored {
  keys: Record<string, string>;
  custom: Custom | null;
}

/** A provider as the dashboard may see it: never the key, only that one is there. */
export interface ProviderState {
  id: string;
  name: string;
  baseUrl: string | null;
  models: string[];
  custom: boolean;
  hasKey: boolean;
  // The last four characters, so the owner can tell two keys apart.
  keyEnd: string | null;
  // A check with this provider can run: a preset needs its key, the custom one its address.
  ready: boolean;
}

/** Everything a call needs, key included. Stays on this computer. */
export interface ResolvedProvider {
  id: string;
  name: string;
  baseUrl: string;
  // Empty for a local model server that asks for none.
  key: string;
  jsonMode: boolean;
  test: Preset["test"];
  models: string[];
}

const isCustom = (v: unknown): v is Custom => isRecord(v) && isString(v.name) && isString(v.baseUrl);

// Short keys would show most of themselves in four characters.
const keyEnd = (key: string | undefined): string | null => (key && key.length >= 12 ? key.slice(-4) : null);

export class CheckerKeys {
  #file: string | null;
  #memory: Stored = { keys: {}, custom: null };
  // One change at a time: two quick saves must not drop one another.
  #queue: Promise<unknown> = Promise.resolve();

  /** `file` null keeps everything in memory (the demo and tests). */
  constructor(file: string | null) {
    this.#file = file;
  }

  async #read(): Promise<Stored> {
    if (!this.#file) return structuredClone(this.#memory);
    const raw = await readFile(this.#file, "utf8").catch((err: unknown) => {
      if (errorCode(err) === "ENOENT") return null;
      throw err;
    });
    if (raw === null) return { keys: {}, custom: null };
    try {
      const data: unknown = JSON.parse(raw);
      if (isRecord(data) && isRecord(data.keys)) {
        // Only keys of providers there are, and only as text.
        const keys = Object.fromEntries(Object.entries(data.keys).filter((e): e is [string, string] => findPreset(e[0]) !== null && isString(e[1]) && keyProblem(e[1]) === null));
        return { keys, custom: isCustom(data.custom) ? data.custom : null };
      }
    } catch {
      // Falls through: a damaged file is never silently replaced by an empty one.
    }
    throw new CheckerError(500, "keys_unreadable", `${this.#file} is damaged. Repair or remove it, then save the keys again.`);
  }

  #change<T>(fn: (data: Stored) => T): Promise<T> {
    const next = this.#queue.then(async () => {
      const data = await this.#read();
      const out = fn(data);
      if (!this.#file) {
        this.#memory = data;
        return out;
      }
      await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      // Written whole next to the file, then moved over it: a reader never
      // meets half a file, and the temp file is private from its first byte.
      const tmp = `${this.#file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.#file);
      return out;
    });
    this.#queue = next.catch(() => {});
    return next;
  }

  /** Every provider with its state. Holds no key. */
  async list(): Promise<ProviderState[]> {
    const data = await this.#read();
    return PRESETS.map((p) => {
      const custom = p.id === CUSTOM_ID;
      const key = data.keys[p.id];
      const baseUrl = custom ? (data.custom?.baseUrl ?? null) : p.baseUrl;
      return {
        id: p.id,
        name: custom ? (data.custom?.name ?? p.name) : p.name,
        baseUrl,
        models: p.models,
        custom,
        hasKey: Boolean(key),
        keyEnd: keyEnd(key),
        ready: custom ? Boolean(baseUrl) : Boolean(key),
      };
    });
  }

  /** Why a workflow cannot use this provider yet, or null. */
  async problemFor(id: string): Promise<string | null> {
    const state = (await this.list()).find((p) => p.id === id);
    if (!state) return "Pick a provider for the independent check.";
    if (state.ready) return null;
    return state.custom
      ? "The independent check uses your custom provider, which has no base URL yet. Add it in Settings, under Checker models."
      : `The independent check uses ${state.name}, which has no API key yet. Add one in Settings, under Checker models.`;
  }

  /** `id` and `raw` are what a request sent. */
  async setKey(id: unknown, raw: unknown): Promise<void> {
    const preset = findPreset(id);
    if (!preset) throw new CheckerError(404, "no_provider", "There is no such provider.");
    const problem = keyProblem(raw);
    if (problem || !isString(raw)) throw new CheckerError(400, "bad_key", problem ?? "Paste the API key first.");
    const key = raw.trim();
    await this.#change((data) => void (data.keys[preset.id] = key));
  }

  async removeKey(id: unknown): Promise<void> {
    const preset = findPreset(id);
    if (!preset) throw new CheckerError(404, "no_provider", "There is no such provider.");
    await this.#change((data) => void delete data.keys[preset.id]);
  }

  /**
   * The owner's own provider: a name, where its API is, and a key when one was
   * typed. All of it is checked before any of it is saved. A key belongs to
   * the address it was saved for: a new address without a new key drops the
   * old one, so it is never sent to a server it was not meant for.
   */
  async setCustom(raw: unknown): Promise<void> {
    const input = isRecord(raw) ? raw : {};
    const name = isString(input.name) ? input.name.replace(/\p{Cc}|\p{Cf}/gu, "").trim() : "";
    if (!name) throw new CheckerError(400, "bad_custom", "Give your provider a name.");
    if (name.length > NAME_MAX) throw new CheckerError(400, "bad_custom", `Keep the name under ${NAME_MAX} characters.`);
    const cleaned = cleanBaseUrl(input.baseUrl);
    if ("problem" in cleaned) throw new CheckerError(400, "bad_url", cleaned.problem);
    let key: string | null = null;
    if ("key" in input) {
      const problem = keyProblem(input.key);
      if (problem || !isString(input.key)) throw new CheckerError(400, "bad_key", problem ?? "Paste the API key first.");
      key = input.key.trim();
    }
    await this.#change((data) => {
      if (key) data.keys[CUSTOM_ID] = key;
      else if (data.custom?.baseUrl !== cleaned.url) delete data.keys[CUSTOM_ID];
      data.custom = { name, baseUrl: cleaned.url };
    });
  }

  /** Forgets the custom provider, its key included. */
  async removeCustom(): Promise<void> {
    await this.#change((data) => {
      data.custom = null;
      delete data.keys[CUSTOM_ID];
    });
  }

  /** The provider with its key, for a call from this computer. Null when it cannot be called yet. */
  async resolve(id: unknown): Promise<ResolvedProvider | null> {
    const preset = findPreset(id);
    if (!preset) return null;
    const data = await this.#read();
    const key = data.keys[preset.id] ?? "";
    const custom = preset.id === CUSTOM_ID;
    // The stored address is checked again: the file may have been edited by hand.
    const address = custom ? cleanBaseUrl(data.custom?.baseUrl) : { url: preset.baseUrl ?? "" };
    if ("problem" in address || !address.url) return null;
    if (!custom && !key) return null;
    return { id: preset.id, name: custom ? (data.custom?.name ?? preset.name) : preset.name, baseUrl: address.url, key, jsonMode: preset.jsonMode, test: preset.test, models: preset.models };
  }
}
