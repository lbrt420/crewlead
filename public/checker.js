// The providers of the independent check: the shared list for the workflow
// editor, and the "Checker models" card on the Settings page where their keys
// are saved. The server never sends a key back, so a key field is only ever
// filled by the person typing into it.

import { h, renderInto, text } from "/ui.js";

const TIMEOUT_MS = 8000;
// The test asks the provider and waits for it.
const TEST_TIMEOUT_MS = 30_000;
const NO_ANSWER = "No answer from the dashboard server. Check that it is running.";

async function api(path, body, timeout = TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(path, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeout),
      ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Error(NO_ANSWER);
  }
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw new Error(text(answer?.message) ?? (res.status === 403 ? "This login cannot change the checker models." : `The server refused it (${res.status}).`));
  return answer;
}

function normalize(answer) {
  if (!Array.isArray(answer?.providers)) return null;
  return answer.providers
    .filter((p) => p && typeof p === "object" && text(p.id) && text(p.name))
    .map((p) => ({
      id: p.id,
      name: p.name,
      baseUrl: text(p.baseUrl),
      models: Array.isArray(p.models) ? p.models.filter(text) : [],
      custom: p.custom === true,
      hasKey: p.hasKey === true,
      keyEnd: text(p.keyEnd),
      ready: p.ready === true,
    }));
}

// ---------- the list, shared with the workflow editor ----------

export const checkers = {
  providers: null,
  error: null,
  listeners: new Set(),
  version: 0,
  set(answer) {
    const next = normalize(answer);
    if (!next) return;
    this.version += 1;
    this.providers = next;
    this.error = null;
    for (const fn of this.listeners) fn();
  },
  async load() {
    const version = this.version;
    try {
      const answer = await api("/api/checker/providers");
      // A save finished meanwhile: this answer is older than what is shown.
      if (version === this.version) this.set(answer);
    } catch (err) {
      if (version !== this.version) return;
      this.error = err.message;
      for (const fn of this.listeners) fn();
    }
  },
  find(id) {
    return this.providers?.find((p) => p.id === id) ?? null;
  },
  /** Why a workflow cannot use this provider yet, or null. Worded like the server's refusal. */
  problemFor(id) {
    const p = this.find(id);
    if (!p || p.ready) return null;
    return p.custom
      ? "The independent check uses your custom provider, which has no base URL yet. Add it in Settings, under Checker models."
      : `The independent check uses ${p.name}, which has no API key yet. Add one in Settings, under Checker models.`;
  },
};

// ---------- the Settings card ----------

export function setupCheckerSettings({ announce }) {
  const list = document.getElementById("checker-list");
  let canEdit = false;
  // Per provider: what is being done, the last answer, and what was typed.
  // Typed text lives here so a redraw of the list never drops it.
  const rows = new Map();
  const row = (id) => {
    if (!rows.has(id)) rows.set(id, { busy: null, result: null, confirming: false, key: "", name: null, baseUrl: null });
    return rows.get(id);
  };

  const stateLine = (p) => {
    if (p.custom && !p.baseUrl) return { tone: "neutral", words: "Not set up" };
    if (p.hasKey) return { tone: "done", words: p.keyEnd ? `Key saved, ends in ${p.keyEnd}` : "Key saved" };
    return p.custom ? { tone: "done", words: "Set up, no key" } : { tone: "neutral", words: "No key" };
  };

  async function run(p, what, call, done) {
    const r = row(p.id);
    if (r.busy || !canEdit) return;
    r.busy = what;
    r.result = null;
    r.confirming = false;
    paint();
    try {
      const answer = await call();
      r.busy = null;
      r.result = done(answer);
      // Only a list changes what is saved; a test answers with a verdict.
      if (answer?.providers) checkers.set(answer);
    } catch (err) {
      r.busy = null;
      r.result = { tone: "failed", words: err.message };
    }
    announce?.(`${p.name}: ${r.result.words}`);
    paint();
  }

  function save(p) {
    const r = row(p.id);
    const key = r.key.trim();
    const body = p.custom ? { name: (r.name ?? p.name).trim(), baseUrl: (r.baseUrl ?? p.baseUrl ?? "").trim(), ...(key ? { key } : {}) } : { key };
    if (!p.custom && !key) {
      r.result = { tone: "failed", words: "Paste the API key first." };
      return paint();
    }
    return run(p, "save", () => api(`/api/checker/providers/${p.id}/key`, body), () => {
      // The key is gone from the page the moment it is saved.
      Object.assign(r, { key: "", name: null, baseUrl: null });
      return { tone: "done", words: p.custom ? "Saved." : "Key saved." };
    });
  }

  const test = (p) =>
    run(p, "test", () => api(`/api/checker/providers/${p.id}/test`, {}, TEST_TIMEOUT_MS), (answer) => ({
      tone: answer?.ok === true ? "done" : "failed",
      words: text(answer?.message) ?? "The provider gave no answer.",
    }));

  const remove = (p) =>
    run(p, "remove", () => api(`/api/checker/providers/${p.id}/remove`, {}), () => {
      Object.assign(row(p.id), { key: "", name: null, baseUrl: null });
      return { tone: "neutral", words: p.custom ? "Removed." : "Key removed." };
    });

  // Typing never redraws: the caret would jump. Only the button's look follows.
  function field(p, name, props) {
    const r = row(p.id);
    const input = h("input", { class: "search-input checker-input", autocomplete: "off", autocapitalize: "off", spellcheck: "false", disabled: !canEdit || Boolean(r.busy) || null, dataset: { focusKey: `checker-${name}:${p.id}` }, ...props });
    input.value = r[name] ?? props.value ?? "";
    input.addEventListener("input", () => {
      r[name] = input.value;
      if (r.result?.tone === "failed") {
        r.result = null;
        paint();
      }
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") save(p);
    });
    return input;
  }

  function button(p, what, label, onclick, { tone = "ghost", off = false } = {}) {
    const r = row(p.id);
    const working = r.busy === what;
    return h(
      "button",
      { class: `btn btn-${tone}`, type: "button", "aria-disabled": String(off || Boolean(r.busy) || !canEdit), dataset: { focusKey: `checker-${what}:${p.id}` }, onclick: () => !off && onclick() },
      working ? h("span", { class: "spinner", "aria-hidden": "true" }) : null,
      label,
    );
  }

  function providerRow(p) {
    const r = row(p.id);
    const state = stateLine(p);
    const keyId = `checker-key-${p.id}`;
    const saved = p.custom ? Boolean(p.baseUrl) : p.hasKey;
    const actions = r.confirming
      ? [
          h("p", { class: "checker-ask", tabindex: "-1", dataset: { focusKey: `checker-ask:${p.id}` } }, p.custom ? "Remove this provider and its key?" : `Remove the ${p.name} key? A workflow that uses it then holds every push.`),
          button(p, "remove", "Yes, remove", () => remove(p), { tone: "danger" }),
          button(p, "keep", "Keep it", () => {
            r.confirming = false;
            paint(`checker-ask-remove:${p.id}`);
          }),
        ]
      : [
          button(p, "save", r.busy === "save" ? "Saving" : p.custom ? "Save" : p.hasKey ? "Replace key" : "Save key", () => save(p), { tone: "primary" }),
          button(p, "test", r.busy === "test" ? "Testing" : "Test", () => test(p), { off: !p.ready }),
          saved
            ? button(p, "ask-remove", "Remove", () => {
                r.confirming = true;
                r.result = null;
                paint(`checker-ask:${p.id}`);
              })
            : null,
        ];
    return h(
      "li",
      { class: "checker-row", dataset: { ready: String(p.ready) } },
      h("div", { class: "checker-head" }, h("h3", null, p.custom ? (p.baseUrl ? p.name : "Custom") : p.name), h("span", { class: "checker-state", dataset: { tone: state.tone } }, state.words)),
      p.custom
        ? [
            h("p", { class: "setting-hint" }, "Any API that speaks the OpenAI chat completions format, also a model server on this computer. The key is optional."),
            h(
              "div",
              { class: "checker-custom" },
              h("label", { class: "sr-only", for: `checker-name-${p.id}` }, "Name of your provider"),
              field(p, "name", { id: `checker-name-${p.id}`, type: "text", maxlength: "40", placeholder: "Name", value: p.baseUrl ? p.name : "" }),
              h("label", { class: "sr-only", for: `checker-url-${p.id}` }, "Base URL of its API"),
              field(p, "baseUrl", { id: `checker-url-${p.id}`, type: "url", maxlength: "300", placeholder: "Base URL, for example https://example.com/v1", value: p.baseUrl ?? "" }),
            ),
          ]
        : null,
      h(
        "div",
        { class: "checker-form" },
        h("label", { class: "sr-only", for: keyId }, `API key for ${p.custom ? "your provider" : p.name}`),
        // Never filled from the server: there is no key in what the server sends.
        field(p, "key", { id: keyId, type: "password", maxlength: "512", placeholder: p.hasKey ? "Paste a new key to replace it" : p.custom ? "API key, if it needs one" : "Paste the API key", autocomplete: "new-password" }),
        h("div", { class: "checker-actions" }, actions),
      ),
      // Always in the tree: a live region only speaks when its text changes.
      h("p", { class: "checker-result", role: "status", dataset: { tone: r.result?.tone ?? "neutral" } }, r.result?.words ?? ""),
    );
  }

  function paint(focusKey) {
    const signature = JSON.stringify([checkers.providers, checkers.error, canEdit, [...rows].map(([id, r]) => [id, r.busy, r.result, r.confirming])]);
    renderInto(list, signature, () => {
      if (!checkers.providers) {
        return checkers.error
          ? h("p", { class: "checker-result", dataset: { tone: "failed" } }, `${checkers.error} `, h("button", { class: "patch-retry", type: "button", dataset: { focusKey: "checker-retry" }, onclick: () => void checkers.load() }, "Try again"))
          : h("div", { class: "skeleton checker-skeleton", "aria-hidden": "true" });
      }
      if (!checkers.providers.length) return h("p", { class: "setting-hint" }, "This server offers no checker providers.");
      return h("ul", { class: "checker-rows" }, checkers.providers.map(providerRow));
    });
    if (focusKey) [...list.querySelectorAll("[data-focus-key]")].find((el) => el.dataset.focusKey === focusKey)?.focus();
  }

  checkers.listeners.add(() => paint());

  return {
    setCapabilities(caps) {
      canEdit = caps.canStartRuns === true;
      paint();
    },
    load: () => checkers.load(),
  };
}
