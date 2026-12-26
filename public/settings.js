// Settings page: how many agents may run at once, Auto PR. Read only unless this login may start runs.

import { h, renderInto, text } from "/ui.js";

const REQUEST_TIMEOUT_MS = 2500;
const SAVE_TIMEOUT_MS = 8000;
const SAVE_FAILED = "Could not save. Try again.";
const SAVE_FORBIDDEN = "This login is not allowed to change settings.";
// "Saved" stays a moment so the click gets an answer, then steps aside.
const SAVED_NOTE_MS = 2500;

export function setupSettings({ announce, onChange }) {
  const $ = (id) => document.getElementById(id);
  const dom = {
    readonly: $("settings-readonly"),
    segments: $("agents-segments"),
    agentsStatus: $("agents-status"),
    agentsError: $("agents-error"),
    autoPrSetting: $("auto-pr-setting"),
    autoPr: $("auto-pr"),
    autoPrError: $("auto-pr-error"),
    glance: $("settings-glance"),
    glanceAutoPr: $("glance-auto-pr"),
    glanceAgents: $("glance-agents"),
  };

  const state = {
    // null until the server answered.
    settings: null,
    loadFailed: false,
    canEdit: false,
    capabilities: null,
    agents: { saving: false, queued: null, error: null, saved: false },
    autoPr: { saving: false, error: null },
  };

  let loadBusy = false;
  // Bumped by every save; a load that saw a save start answers too late.
  let saves = 0;
  let savedTimer = null;

  function normalize(body) {
    if (!body || typeof body !== "object") return null;
    const limit = Number.isInteger(body.maxAgentsLimit) && body.maxAgentsLimit > 0 ? body.maxAgentsLimit : null;
    const maxAgents = Number.isInteger(body.maxAgents) && body.maxAgents > 0 ? body.maxAgents : null;
    return {
      autoPr: typeof body.autoPr === "boolean" ? body.autoPr : null,
      maxAgents,
      // An older server has no limit: the current value is then the only choice.
      maxAgentsLimit: limit ?? maxAgents,
    };
  }

  async function load() {
    if (loadBusy || state.agents.saving || state.autoPr.saving) return;
    loadBusy = true;
    const seen = saves;
    try {
      const res = await fetch("/api/settings", { cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      const next = res.ok ? normalize(await res.json()) : null;
      // A save that started meanwhile knows better than this older answer.
      if (next && seen === saves && !state.agents.saving && !state.autoPr.saving) {
        if (state.settings && next.autoPr !== state.settings.autoPr) state.autoPr.error = null;
        if (state.settings && next.maxAgents !== state.settings.maxAgents) state.agents.error = null;
        state.settings = next;
        state.loadFailed = false;
      } else if (!next && !state.settings) state.loadFailed = true;
    } catch {
      // The page keeps the last known values; the next round asks again.
      if (!state.settings) state.loadFailed = true;
    } finally {
      loadBusy = false;
    }
    paint();
    if (state.settings) onChange?.(state.settings);
  }

  async function post(patch) {
    saves += 1;
    let failure = SAVE_FAILED;
    let next = null;
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
        signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
      });
      const body = await res.json().catch(() => null);
      if (res.ok) next = normalize(body);
      if (next) failure = null;
      else if (res.status === 403) failure = SAVE_FORBIDDEN;
      else if (text(body?.message)) failure = body.message;
    } catch {
      // Timeout or no connection: the generic message already says what to do.
    }
    return { next, failure };
  }

  // ---------- agents at once ----------

  async function saveAgents(n) {
    if (!state.canEdit || !state.settings) return;
    // One save at a time; quick clicks keep only the last choice.
    if (state.agents.saving) {
      state.agents.queued = n;
      paint();
      return;
    }
    if (n === state.settings.maxAgents) return;
    state.agents = { saving: true, queued: null, error: null, saved: false, wanted: n };
    paint();
    const { next, failure } = await post({ maxAgents: n });
    const queued = state.agents.queued;
    if (next) state.settings = { ...state.settings, ...next };
    state.agents = { saving: false, queued: null, error: failure, saved: !failure };
    paint();
    if (!failure) {
      announce?.(`Agents at once set to ${state.settings.maxAgents}`);
      clearTimeout(savedTimer);
      savedTimer = setTimeout(() => {
        state.agents.saved = false;
        paint();
      }, SAVED_NOTE_MS);
      onChange?.(state.settings);
    }
    if (queued !== null && queued !== state.settings.maxAgents) saveAgents(queued);
  }

  function paintSegments() {
    const s = state.settings;
    const shown = state.agents.saving ? (state.agents.queued ?? state.agents.wanted) : s?.maxAgents;
    const signature = JSON.stringify([s?.maxAgentsLimit, shown, state.canEdit, state.loadFailed, Boolean(s)]);
    renderInto(dom.segments, signature, () => {
      if (!s) {
        return state.loadFailed
          ? h("p", { class: "setting-hint" }, "Could not load the settings. Trying again in a moment.")
          : h("div", { class: "skeleton segments-skeleton", "aria-hidden": "true" });
      }
      const limit = Math.max(s.maxAgentsLimit ?? 1, shown ?? 1);
      return Array.from({ length: limit }, (_, i) => {
        const n = i + 1;
        const input = h("input", {
          class: "segment-input",
          type: "radio",
          name: "max-agents",
          id: `max-agents-${n}`,
          value: String(n),
          disabled: !state.canEdit || null,
          dataset: { focusKey: `max-agents-${n}` },
        });
        input.checked = n === shown;
        input.addEventListener("change", () => {
          if (input.checked) saveAgents(n);
        });
        return h(
          "label",
          { class: "segment", for: input.id },
          input,
          h("span", { class: "segment-face" }, String(n)),
          h("span", { class: "sr-only" }, n === 1 ? " agent" : " agents"),
        );
      });
    });
    dom.segments.setAttribute("aria-busy", String(state.agents.saving));

    let status = "";
    if (state.agents.saving) status = "Saving";
    else if (state.agents.saved) status = "Saved. Applies to the next run started.";
    if (dom.agentsStatus.textContent !== status) dom.agentsStatus.textContent = status;
    dom.agentsStatus.dataset.tone = state.agents.saved ? "done" : "neutral";
    const error = state.agents.error ?? "";
    if (dom.agentsError.textContent !== error) dom.agentsError.textContent = error;
  }

  // ---------- auto PR ----------

  async function saveAutoPr() {
    const wanted = dom.autoPr.checked;
    // One save at a time: a second flip while saving is put back.
    if (state.autoPr.saving || !state.canEdit || !state.settings) {
      dom.autoPr.checked = !wanted;
      return;
    }
    state.autoPr = { saving: true, error: null };
    dom.autoPrSetting.dataset.saving = "true";
    const { next, failure } = await post({ autoPr: wanted });
    if (next) state.settings = { ...state.settings, ...next };
    // On failure the switch goes back: paint draws it from the last answer.
    state.autoPr = { saving: false, error: failure };
    delete dom.autoPrSetting.dataset.saving;
    if (!failure) {
      announce?.(`Auto PR ${state.settings.autoPr ? "on" : "off"}`);
      onChange?.(state.settings);
    }
    paint();
  }

  function paintAutoPr() {
    const value = state.settings?.autoPr;
    dom.autoPrSetting.hidden = typeof value !== "boolean";
    dom.autoPr.disabled = !state.canEdit;
    if (!state.autoPr.saving && typeof value === "boolean" && dom.autoPr.checked !== value) dom.autoPr.checked = value;
    const error = state.autoPr.error ?? "";
    if (dom.autoPrError.textContent !== error) dom.autoPrError.textContent = error;
  }

  // ---------- sidebar glance ----------

  function paintGlance() {
    const s = state.settings;
    dom.glance.hidden = !s;
    if (!s) return;
    const auto = s.autoPr === null ? "Unknown" : s.autoPr ? "On" : "Off";
    if (dom.glanceAutoPr.textContent !== auto) dom.glanceAutoPr.textContent = auto;
    dom.glanceAutoPr.dataset.on = String(s.autoPr === true);
    const agents = s.maxAgents ? String(s.maxAgents) : "?";
    if (dom.glanceAgents.textContent !== agents) dom.glanceAgents.textContent = agents;
  }

  function paint() {
    dom.readonly.hidden = state.canEdit || !state.capabilities;
    paintSegments();
    paintAutoPr();
    paintGlance();
  }

  dom.autoPr.addEventListener("change", saveAutoPr);

  return {
    load,
    setCapabilities(capabilities) {
      state.capabilities = capabilities;
      state.canEdit = capabilities.canStartRuns === true;
      paint();
    },
    get autoPr() {
      return state.settings?.autoPr ?? null;
    },
  };
}
