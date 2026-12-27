// The owner's workflows: the shared list for the pickers, and the editor.

import { emptyNote, h, icon, renderInto, settingsLinkParts, text } from "/ui.js";
import { checkers } from "/checker.js";
import { CHECK_MODEL_MAX, CHECK_NOTE, INSTRUCTIONS_MAX, KINDS, LABEL_MAX, MAX_FIX_ROUNDS, MAX_STEPS, NAME_MAX, namedSteps, orderProblem, stepsLine, workflowProblem } from "/workflow-rules.js";

const TIMEOUT_MS = 8000;
const NEW = "new";
// Lighter work: these follow a list or write up what already happened.
const LIGHT = new Set(["walkthrough", "report"]);
export const STEP_ICON = { plan: "planner", implement: "implementer", review: "reviewer", walkthrough: "walker", report: "report", custom: "pencil", check: "shield" };

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, {
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Error("No answer from the dashboard server. Check that it is running.");
  }
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(res.status === 403 ? "This login cannot see or change workflows." : (text(answer?.message) ?? `The server refused it (${res.status}).`)), { code: answer?.error });
  return answer;
}

// ---------- the list, shared by the editor, the plan card and New run ----------

export const library = {
  workflows: null,
  defaultId: null,
  error: null,
  listeners: new Set(),
  version: 0,
  set(answer) {
    this.version += 1;
    this.workflows = answer.workflows;
    this.defaultId = answer.defaultId;
    this.error = null;
    for (const fn of this.listeners) fn();
  },
  async load() {
    const version = this.version;
    try {
      const answer = await api("/api/workflows");
      // A save finished meanwhile: this answer is older than what is shown.
      if (version === this.version) this.set(answer);
    } catch (err) {
      if (version !== this.version) return;
      this.error = err.message;
      for (const fn of this.listeners) fn();
    }
  },
  // The wanted one, or the default when it was deleted meanwhile.
  pick(id) {
    return this.workflows?.find((w) => w.id === id) ?? this.workflows?.find((w) => w.id === this.defaultId) ?? null;
  },
};

/** A select with the owner's workflows. */
export function workflowSelect({ id, value, onChange, disabled = false }) {
  const select = h(
    "select",
    { class: "field-select", id, disabled: disabled || null, dataset: { focusKey: id } },
    (library.workflows ?? []).map((w) => h("option", { value: w.id }, w.id === library.defaultId ? `${w.name} (default)` : w.name)),
  );
  select.value = value;
  select.addEventListener("change", () => onChange(select.value));
  return select;
}

export const isWalked = (w) => w.steps.some((s) => s.kind === "walkthrough");
export const NOT_WALKED = "Nobody tries this on the running app, so it always waits for your look.";

const checkStep = (w) => w.steps.find((s) => s.kind === "check") ?? null;
/** For a workflow with the independent check: who gets the diff. Null without one. */
export function sentTo(w) {
  const step = checkStep(w);
  if (!step) return null;
  const who = checkers.find(step.provider)?.name ?? "another provider";
  return `Independent check: the diff and the issue text of this run are sent to ${who} (${step.model}).`;
}

// ---------- the editor ----------

export function setupWorkflows({ announce }) {
  const $ = (id) => document.getElementById(id);
  const dom = { view: $("view-workflows"), list: $("workflow-list"), editor: $("workflow-editor"), add: $("workflow-new") };
  let models = [];
  let canEdit = false;
  let visible = false;
  let open = null;
  let saving = false;
  let message = null; // { tone, text }
  let confirming = false;
  let nextId = 0;
  // Unsaved work per workflow, kept while the owner looks at another one.
  const drafts = new Map();
  // What each draft started from: another device may save in between.
  const base = new Map();
  // Which step has its instructions open, by its local id.
  const unfolded = new Set();
  let foot = null;

  const strip = (w) => JSON.stringify({ name: w.name.trim(), fixRounds: w.fixRounds, steps: w.steps.map(({ kind, model, instructions, label, provider }) => ({ kind, model: model.trim(), instructions: instructions.trim(), label: label?.trim(), provider })) });
  const savedOf = (id) => library.workflows?.find((w) => w.id === id) ?? null;
  const toDraft = (w) => ({ ...structuredClone(w), steps: w.steps.map((s) => ({ ...s, lid: ++nextId })) });
  const isDirty = (id) => drafts.has(id) && strip(drafts.get(id)) !== base.get(id);
  const begin = (id, d, from = strip(d)) => {
    drafts.set(id, d);
    base.set(id, from);
  };
  const modelFor = (kind) => (models.find((m) => m.short === (LIGHT.has(kind) ? "sonnet" : "opus")) ?? models[0])?.id ?? "";
  // A provider that can already be called comes first: the step then works as it is added.
  const firstChecker = () => checkers.providers?.find((p) => p.ready) ?? checkers.providers?.[0] ?? null;
  function newStep(kind) {
    const lid = ++nextId;
    if (kind !== "check") return { kind, model: modelFor(kind), instructions: "", ...(kind === "custom" ? { label: "" } : {}), lid };
    const p = firstChecker();
    return { kind, provider: p?.id ?? "", model: p?.models[0] ?? "", instructions: "", lid };
  }
  // Everything that keeps this draft from being saved: the shared rules, then a provider that cannot be called yet.
  const problemOf = (d) => workflowProblem(d, models.map((m) => m.id), checkers.providers?.map((p) => p.id) ?? null) ?? (checkStep(d) ? checkers.problemFor(checkStep(d).provider) : null);

  function draft() {
    if (!open) return null;
    if (!drafts.has(open)) {
      const saved = savedOf(open);
      if (saved) begin(open, toDraft(saved));
      else if (open === NEW && models.length) begin(NEW, { name: "", fixRounds: MAX_FIX_ROUNDS, steps: ["implement", "review"].map(newStep) });
    }
    return drafts.get(open) ?? null;
  }

  // ---------- list ----------

  function renderList() {
    const rows = library.workflows;
    renderInto(dom.list, JSON.stringify([rows, library.defaultId, library.error, open, [...drafts.keys()].filter(isDirty)]), () => {
      if (!rows) return h("p", { class: "chat-empty" }, library.error ?? "Loading workflows");
      return h(
        "ul",
        { class: "chat-rows" },
        rows.map((w) =>
          h(
            "li",
            null,
            h(
              "a",
              { class: "chat-row", href: `#workflows/${w.id}`, "aria-current": w.id === open ? "true" : null, dataset: { focusKey: w.id } },
              h("span", { class: "chat-row-title" }, w.name),
              h(
                "span",
                { class: "chat-row-meta" },
                isDirty(w.id) ? h("strong", { class: "chat-needs" }, "Not saved") : h("span", null, `${w.steps.length} ${w.steps.length === 1 ? "step" : "steps"}`),
                w.id === library.defaultId ? h("span", { class: "chat-row-time" }, "Default") : null,
              ),
            ),
          ),
        ),
      );
    });
  }

  // ---------- editor ----------

  function edit(change) {
    if (!canEdit || saving) return;
    change(draft());
    message = null;
    confirming = false;
    renderEditor();
  }

  // Text is typed into the draft without a redraw, so the caret stays put.
  function typed(change) {
    change(draft());
    message = null;
    paintFoot();
    renderList();
  }

  function move(i, by) {
    edit((d) => {
      const [step] = d.steps.splice(i, 1);
      d.steps.splice(i + by, 0, step);
      announce(`${step.label || KINDS[step.kind].label} is now step ${i + by + 1}`);
    });
  }

  // Why a step cannot go there, or null. A broken order may move freely.
  function moveProblem(steps, i, by) {
    if (i + by < 0) return "Already the first step.";
    if (i + by >= steps.length) return "Already the last step.";
    const next = [...steps];
    next.splice(i + by, 0, ...next.splice(i, 1));
    return orderProblem(steps) ? null : orderProblem(next);
  }

  function add(kind) {
    edit((d) => {
      const at = (k) => d.steps.findIndex((s) => s.kind === k);
      const before = (k) => (at(k) < 0 ? d.steps.length : at(k));
      // The check reads the finished change, so steps that write code go in front of it.
      const tail = Math.min(before("check"), before("report"));
      const where = { plan: before("implement"), report: d.steps.length, check: before("report"), walkthrough: tail, custom: tail, implement: tail, review: Math.min(before("walkthrough"), tail) }[kind];
      const step = newStep(kind);
      d.steps.splice(where, 0, step);
      if (kind === "custom") unfolded.add(step.lid);
      announce(`${KINDS[kind].label} added`);
      focusNext = kind === "custom" ? `label:${step.lid}` : kind === "check" ? `provider:${step.lid}` : `model:${step.lid}`;
    });
  }
  let focusNext = null;

  function stepCard(step, i, d) {
    const kind = KINDS[step.kind];
    const name = namedSteps(d.steps)[i].label || kind.label;
    const mover = (by, word, mark) => {
      const problem = moveProblem(d.steps, i, by);
      return h(
        "button",
        {
          class: "icon-button", type: "button", "aria-label": `Move ${name} ${word}`, title: problem ?? `Move ${word}`, "aria-disabled": String(Boolean(problem) || !canEdit),
          dataset: { focusKey: `${word}:${step.lid}` }, onclick: () => (problem ? announce(problem) : move(i, by)),
        },
        icon(mark),
      );
    };
    const model = step.kind === "check" ? null : h(
      "select",
      { class: "field-select", "aria-label": `Model for ${name}`, disabled: !canEdit || null, dataset: { focusKey: `model:${step.lid}` } },
      models.map((m) => h("option", { value: m.id }, m.label)),
    );
    if (model) {
      model.value = step.model;
      model.addEventListener("change", () => typed(() => (step.model = model.value)));
    }

    const words = h("textarea", {
      class: "workflow-words", id: `words-${step.lid}`, rows: "4", maxlength: String(INSTRUCTIONS_MAX), readonly: !canEdit || null, dataset: { focusKey: `words:${step.lid}` },
      placeholder: step.kind === "custom" ? "What should the agent do in this step?" : "Extra instructions, on top of what this step always does",
    });
    words.value = step.instructions;
    words.addEventListener("input", () => typed(() => (step.instructions = words.value)));
    const more = h(
      "details",
      { class: "workflow-more", open: unfolded.has(step.lid) || null },
      h("summary", { dataset: { focusKey: `more:${step.lid}` } }, step.kind === "custom" ? "Instructions" : step.instructions.trim() ? "Extra instructions, in use" : "Extra instructions"),
      h("label", { class: "sr-only", for: words.id }, `Instructions for ${name}`),
      words,
    );
    more.addEventListener("toggle", () => (more.open ? unfolded.add(step.lid) : unfolded.delete(step.lid)));

    let title = h("h3", null, name);
    if (step.kind === "custom") {
      title = h("input", { class: "workflow-label", type: "text", maxlength: String(LABEL_MAX), placeholder: "Name of this step", "aria-label": "Name of this step", autocomplete: "off", readonly: !canEdit || null, dataset: { focusKey: `label:${step.lid}` } });
      title.value = step.label;
      title.addEventListener("input", () => typed(() => (step.label = title.value)));
    }
    return h(
      "li",
      { class: "workflow-step" },
      h("span", { class: "workflow-mark", "aria-hidden": "true" }, icon(STEP_ICON[step.kind])),
      h(
        "div",
        { class: "workflow-card" },
        h("div", { class: "workflow-card-head" }, h("div", { class: "workflow-card-name" }, title, h("p", null, kind.hint)), h("div", { class: "workflow-tools" }, mover(-1, "up", "up"), mover(1, "down", "down"), removeButton(step, name))),
        h("div", { class: "workflow-card-body" }, model ?? checkPickers(step), more),
      ),
    );
  }

  // The independent check: which provider, and which of its models. The model
  // is free text with suggestions, because providers rename theirs often.
  function checkPickers(step) {
    const all = checkers.providers;
    if (!all) return h("p", { class: "workflow-check-note" }, checkers.error ?? "Loading the providers");
    const provider = h(
      "select",
      { class: "field-select", "aria-label": "Provider of the independent check", disabled: !canEdit || null, dataset: { focusKey: `provider:${step.lid}` } },
      all.map((p) => h("option", { value: p.id }, p.ready ? p.name : `${p.name} (${p.custom ? "not set up" : "no key"})`)),
    );
    provider.value = step.provider;
    provider.addEventListener("change", () =>
      edit(() => {
        const was = checkers.find(step.provider);
        // A suggested name belongs to the provider it came from; a typed one is the owner's.
        if (!step.model.trim() || was?.models.includes(step.model)) step.model = checkers.find(provider.value)?.models[0] ?? "";
        step.provider = provider.value;
        focusNext = `provider:${step.lid}`;
      }),
    );
    const picked = checkers.find(step.provider);
    const listId = `check-models-${step.lid}`;
    const model = h("input", {
      class: "search-input workflow-check-model", type: "text", list: listId, maxlength: String(CHECK_MODEL_MAX), placeholder: "Model name", "aria-label": "Model of the independent check",
      autocomplete: "off", autocapitalize: "off", spellcheck: "false", readonly: !canEdit || null, dataset: { focusKey: `model:${step.lid}` },
    });
    model.value = step.model;
    model.addEventListener("input", () => typed(() => (step.model = model.value)));
    const missing = checkers.problemFor(step.provider);
    return [
      provider,
      h("div", null, model, h("datalist", { id: listId }, (picked?.models ?? []).map((m) => h("option", { value: m })))),
      h("p", { class: "workflow-check-note" }, icon("external"), h("span", null, CHECK_NOTE.replace("this provider", picked?.name ?? "this provider"))),
      missing ? h("p", { class: "workflow-check-note", dataset: { tone: "warn" } }, icon("alert"), h("span", null, settingsLinkParts(missing))) : null,
    ];
  }

  function removeButton(step, name) {
    const needed = step.kind === "implement";
    return h(
      "button",
      {
        class: "icon-button", type: "button", "aria-label": `Remove ${name}`, title: needed ? "Every workflow needs Implement" : "Remove", "aria-disabled": String(needed || !canEdit),
        dataset: { focusKey: `remove:${step.lid}` },
        onclick: () => {
          if (needed) return announce("Every workflow needs an Implement step");
          edit((d) => {
            d.steps = d.steps.filter((s) => s !== step);
            announce(`${name} removed`);
            focusNext = "add";
          });
        },
      },
      icon("cross"),
    );
  }

  const fixed = (label, hint, mark) => h("li", { class: "workflow-step", dataset: { fixed: "true" } }, h("span", { class: "workflow-mark", "aria-hidden": "true" }, icon(mark)), h("div", { class: "workflow-fixed" }, h("strong", null, label), h("span", null, hint)));

  function repeatNote(d) {
    if (!isWalked(d)) return h("p", { class: "workflow-note", dataset: { tone: "warn" } }, icon("alert"), NOT_WALKED);
    const select = h("select", { class: "field-select", id: "fix-rounds", disabled: !canEdit || null, dataset: { focusKey: "rounds" } }, Array.from({ length: MAX_FIX_ROUNDS + 1 }, (_, n) => h("option", { value: String(n) }, n === 0 ? "Never" : n === 1 ? "Once" : `Up to ${n} times`)));
    select.value = String(d.fixRounds);
    select.addEventListener("change", () => typed((x) => (x.fixRounds = Number(select.value))));
    return h("div", { class: "workflow-note" }, icon("back"), h("label", { for: "fix-rounds" }, "When the walkthrough finds a problem, go back to Implement"), select);
  }

  function paintFoot() {
    if (!foot) return;
    const d = draft();
    const dirty = isDirty(open);
    const problem = problemOf(d);
    foot.save.setAttribute("aria-disabled", String(!dirty || saving || !canEdit));
    foot.label.textContent = saving ? "Saving" : "Save";
    foot.undo.hidden = !dirty;
    const note = message ?? (dirty ? { tone: problem ? "warn" : "neutral", text: problem ?? "Not saved yet" } : { tone: "neutral", text: "" });
    // "Settings" in a message is the way there.
    if (foot.note.textContent !== note.text) foot.note.replaceChildren(...settingsLinkParts(note.text));
    foot.note.dataset.tone = note.tone;
  }

  function renderEditor() {
    dom.view.dataset.open = String(Boolean(open));
    dom.editor.hidden = !open;
    if (!open) return;
    const d = draft();
    if (!d) {
      foot = null;
      dom.editor.replaceChildren(emptyNote(library.error ?? (library.workflows && models.length ? "This workflow is gone. Pick another one." : "Loading")));
      return;
    }
    const focusKey = focusNext ?? (dom.editor.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null);
    focusNext = null;
    const scroll = dom.editor.querySelector(".workflow-scroll")?.scrollTop ?? 0;

    const name = h("input", { class: "workflow-name", type: "text", maxlength: String(NAME_MAX), placeholder: "Name, for example Quick fix", "aria-label": "Name of the workflow", autocomplete: "off", readonly: !canEdit || null, dataset: { focusKey: "name" } });
    name.value = d.name;
    name.addEventListener("input", () => typed((x) => (x.name = name.value)));

    const free = Object.entries(KINDS).filter(([kind, k]) => !k.once || !d.steps.some((s) => s.kind === kind));
    const isSaved = open !== NEW;
    const isDefault = open === library.defaultId;
    const adding = canEdit && d.steps.length < MAX_STEPS;
    foot = {
      save: h("button", { class: "btn btn-primary", type: "button", dataset: { focusKey: "save" }, onclick: save }, icon("check"), h("span", null, "Save")),
      undo: h("button", { class: "btn btn-ghost", type: "button", dataset: { focusKey: "undo" }, onclick: undo }, "Undo changes"),
      note: h("p", { class: "workflow-status", role: "status" }),
    };
    foot.label = foot.save.lastElementChild;
    dom.editor.replaceChildren(
      h("header", { class: "chat-head" }, h("a", { class: "icon-button chat-back", href: "#workflows", "aria-label": "All workflows" }, icon("back")), name),
      h(
        "div",
        { class: "workflow-scroll" },
        canEdit ? null : h("p", { class: "workflow-note" }, icon("key"), "Read only for this login."),
        h("ol", { class: "workflow-steps" }, fixed("Setup", "Always first. Prepares the sandbox.", "setup"), d.steps.map((s, i) => stepCard(s, i, d)), fixed("Pull request", "Always last. Waits for you, unless Auto PR is on.", "pr")),
        h(
          "div",
          { class: "workflow-add", role: "group", "aria-label": "Add a step" },
          adding
            ? free.map(([kind, k], i) => h("button", { class: "btn btn-ghost", type: "button", title: k.hint, dataset: { focusKey: i === 0 ? "add" : `add:${kind}` }, onclick: () => add(kind) }, icon("plus"), k.label))
            : canEdit ? h("p", { class: "workflow-status" }, `${MAX_STEPS} steps is the most a workflow can have.`) : null,
        ),
        repeatNote(d),
        isSaved && canEdit
          ? h(
              "div",
              { class: "workflow-extra" },
              isDefault ? h("p", null, "This is your default workflow.") : h("button", { class: "btn btn-ghost", type: "button", dataset: { focusKey: "default" }, onclick: () => act("default", "Now the default") }, "Make default"),
              h("button", { class: "btn btn-ghost", type: "button", dataset: { focusKey: "copy" }, onclick: copy }, "Duplicate"),
              isDefault
                ? null
                : confirming
                  ? [h("button", { class: "btn btn-danger", type: "button", dataset: { focusKey: "delete-yes" }, onclick: () => act("delete", "Deleted") }, "Yes, delete it"), h("button", { class: "btn btn-ghost", type: "button", dataset: { focusKey: "keep" }, onclick: () => ((confirming = false), (focusNext = "delete"), renderEditor()) }, "Keep it")]
                  : h("button", { class: "btn btn-ghost", type: "button", dataset: { focusKey: "delete" }, onclick: () => ((confirming = true), (focusNext = "keep"), renderEditor()) }, "Delete"),
            )
          : null,
      ),
      h("footer", { class: "workflow-foot" }, foot.note, foot.undo, canEdit ? foot.save : null),
    );
    dom.editor.querySelector(".workflow-scroll").scrollTop = scroll;
    paintFoot();
    renderList();
    if (focusKey) [...dom.editor.querySelectorAll("[data-focus-key]")].find((el) => el.dataset.focusKey === focusKey)?.focus({ preventScroll: focusKey !== "add" && !focusKey.startsWith("label:") });
  }

  // ---------- actions ----------

  function undo() {
    drafts.delete(open);
    message = null;
    focusNext = "name";
    renderEditor();
  }

  function copy() {
    if (isDirty(NEW)) {
      message = { tone: "warn", text: "You were still making this one. Save or undo it, then duplicate again." };
      keepMessage = true;
      location.hash = "workflows/new";
      return;
    }
    const d = draft();
    const { id: _, rev: __, ...rest } = structuredClone(d);
    begin(NEW, { ...rest, name: `${d.name} copy`.slice(0, NAME_MAX), steps: rest.steps.map((s) => ({ ...s, lid: ++nextId })) }, "");
    location.hash = "workflows/new";
  }

  async function save() {
    if (saving || !canEdit || !isDirty(open)) return;
    const at = open;
    const d = draft();
    const problem = problemOf(d);
    if (problem) {
      message = { tone: "failed", text: problem };
      announce(problem);
      return paintFoot();
    }
    saving = true;
    const sent = strip(d);
    paintFoot();
    try {
      const answer = await api("/api/workflows", { id: at === NEW ? undefined : at, rev: d.rev, name: d.name, fixRounds: d.fixRounds, steps: d.steps.map(({ lid: _, ...s }) => s) });
      // Words typed while it was saving stay as unsaved work.
      const rev = answer.workflows.find((w) => w.id === answer.savedId)?.rev;
      const more = strip(d) !== sent;
      drafts.delete(at);
      if (more) begin(answer.savedId, { ...d, id: answer.savedId, rev }, sent);
      saving = false;
      const here = open === at;
      // Before the list changes: redrawing "new" would start another blank one.
      if (here) open = answer.savedId;
      library.set(answer);
      announce("Workflow saved");
      if (here) {
        message = more ? null : { tone: "done", text: "Saved. New runs use it from now on." };
        if (at === NEW) location.hash = `workflows/${answer.savedId}`;
      }
    } catch (err) {
      if (err.code === "workflow_changed") {
        await library.load();
        const theirs = savedOf(at);
        // The next Save replaces that version on purpose.
        if (theirs) {
          d.rev = theirs.rev;
          base.set(at, strip(theirs));
        }
      }
      if (open === at) message = { tone: "failed", text: err.message };
      announce(err.message);
    }
    saving = false;
    renderEditor();
  }
  let keepMessage = false;
  let focusList = false;

  async function act(action, done) {
    if (saving) return;
    saving = true;
    const at = open;
    try {
      const answer = await api(`/api/workflows/${at}/${action}`, {});
      saving = false;
      confirming = false;
      if (action === "delete") drafts.delete(at);
      library.set(answer);
      announce(done);
      message = { tone: "done", text: done };
      if (action === "default") focusNext = "copy";
      if (action === "delete" && open === at) {
        focusList = true;
        location.hash = "workflows";
      }
    } catch (err) {
      message = { tone: "failed", text: err.message };
      announce(err.message);
    }
    saving = false;
    renderEditor();
  }

  library.listeners.add(() => {
    if (!visible) return;
    renderList();
    // Another device saved it. Unsaved work here stays; Save then says so.
    const saved = savedOf(open);
    if (open !== NEW && !isDirty(open) && (!saved || strip(saved) !== base.get(open))) drafts.delete(open);
    else if (!isDirty(open) && saved && drafts.has(open)) drafts.get(open).rev = saved.rev;
    // Otherwise no redraw: it would drop the caret.
    if (!drafts.has(open)) renderEditor();
  });
  // A key saved or removed in Settings changes what the step may use.
  checkers.listeners.add(() => visible && renderEditor());
  // The browser asks before a reload or a closed tab drops unsaved work.
  window.addEventListener("beforeunload", (event) => {
    if ([...drafts.keys()].some(isDirty)) event.preventDefault();
  });

  return {
    setCapabilities(caps) {
      const same = canEdit === caps.canStartRuns && JSON.stringify(models) === JSON.stringify(caps.models);
      models = caps.models;
      canEdit = caps.canStartRuns;
      dom.add.hidden = !canEdit;
      if (canEdit && !library.workflows) void library.load();
      if (visible && !same) renderEditor();
    },
    show(target) {
      const next = target || null;
      if (next !== open) {
        // An untouched copy would hide what another device saved later.
        if (open && !isDirty(open)) drafts.delete(open);
        open = next;
        if (!keepMessage) message = null;
        keepMessage = false;
        confirming = false;
      }
      if (!visible) void library.load();
      if (!visible) void checkers.load();
      visible = true;
      // Next to the list there is room for an editor, so it is never empty.
      if (!open && library.workflows && matchMedia("(min-width: 961px)").matches) open = library.defaultId;
      renderList();
      renderEditor();
      if (focusList) dom.add.focus();
      focusList = false;
    },
    hide: () => (visible = false),
  };
}

export { namedSteps, stepsLine };
