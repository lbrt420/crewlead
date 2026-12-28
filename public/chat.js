// The conversations with the lead: the Chat view, and the Lead tab of a run.
// Both show the same one thread, which moves to where it is needed. What the lead writes goes through renderMarkdown, never into HTML.

import { renderMarkdown } from "./run-body.js";
import { isWalked, library, NOT_WALKED, sentTo, stepsLine, workflowSelect } from "./workflows.js";
import { h, icon, idChip, phoneWaitText, renderInto, safeUrl, settingsLinkParts, statusDot, text, timeLabel } from "./ui.js";

const LIST_POLL_MS = 5_000;
const THREAD_POLL_MS = 1_500;
const TIMEOUT_MS = 20_000;
// Starting agents asks the tracker for the issue first.
const APPROVE_TIMEOUT_MS = 45_000;
const STICK_SLACK_PX = 40;
const CHAT_ID = /^c-[0-9a-f]{12}$/;
const SCOPE = { backend: "Backend", web: "Web", app: "App", "full stack": "Full stack" };
const RUNNER_OUTCOME = { stopped: "Stopped", gone: "Had already ended", still_running: "Still running", portal: "Left alone", agents: "Left alone, agents at work" };
const ACTION_STATE = { done: "Done", declined: "Not approved", replaced: "No longer open" };
const PLAN_STATE = { approved: "Approved", filed: "Filed. Starting later uses the issue as it is then.", declined: "Not approved", replaced: "Not used" };

async function api(path, body, timeout = TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(path, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeout),
      ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Error("No answer from the dashboard server. Check that it is running.");
  }
  const answer = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(text(answer?.message) ?? `The server refused it (${res.status}).`);
    err.status = res.status;
    throw err;
  }
  return answer;
}

export function setupChat({ getRun, openRun, announce }) {
  const $ = (id) => document.getElementById(id);
  const dom = {
    view: $("view-chat"), list: $("chat-list"), thread: $("chat-thread"), head: $("chat-head"), strip: $("chat-strip"),
    log: $("chat-log"), messages: $("chat-messages"), now: $("chat-now"), jump: $("chat-jump"), form: $("chat-form"), input: $("chat-input"), send: $("chat-send"),
    stop: $("chat-stop"), error: $("chat-error"),
  };

  let visible = false;
  // The run whose Lead tab shows the thread; null while the Chat view has it.
  let besideRun = null;
  let allowed = true;
  let list = null;
  let listError = null;
  // "new:feature", "new:general", "run:<id>" for a run that has no chat yet, or
  // a chat id; null shows the list on phones.
  let open = null;
  let thread = null;
  let sending = false;
  let answering = null;
  let planError = null;
  let actionError = null;
  // The owner's pick per plan; without one the lead's suggestion counts.
  const picked = new Map();
  let stick = true;
  // Answers for a chat the user has left must not land in the next one.
  let visit = 0;
  // Messages already on the page. They are only ever added to, so reading,
  // selecting and scrolling are never disturbed by a poll.
  let drawn = 0;
  const drafts = new Map();
  const timers = [];

  const isNew = () => Boolean(open?.includes(":"));
  const kind = () => (isNew() ? open.slice(4) : thread?.chat.kind ?? "feature");
  const chatOfRun = (runId) => list?.find((c) => c.kind === "feature" && c.runId === runId) ?? null;
  // Per chat, the last answer of the lead that was on screen. Answers from
  // before this page was opened count as read.
  const read = new Map();

  // ---------- data ----------

  async function pollList() {
    if (document.hidden) return;
    try {
      const got = await api("/api/chats");
      for (const c of got) if (list === null || (visible && c.id === open)) read.set(c.id, c.leadAt);
      list = got;
      listError = null;
      allowed = true;
    } catch (err) {
      if (err.status === 403) allowed = false;
      listError = err.message;
    }
    if (!visible) return;
    renderList();
    // The run got its chat meanwhile, here or on another device.
    if (open?.startsWith("run:") && chatOfRun(besideRun) && !sending) go(chatOfRun(besideRun).id);
    else if (isNew()) renderThread();
  }

  let threadBusy = false;
  async function pollThread() {
    if (!visible || document.hidden || !open || isNew() || threadBusy) return;
    threadBusy = true;
    const mine = visit;
    const id = open;
    try {
      const got = await api(`/api/chats/${id}?after=${thread?.next ?? 0}`);
      if (mine !== visit) return;
      read.set(id, got.chat.leadAt ?? null);
      const hadLead = thread !== null;
      const fresh = got.messages;
      thread = { chat: got.chat, activity: got.activity, next: got.next, messages: [...(thread?.messages ?? []), ...fresh], lost: null };
      if (hadLead && fresh.length) {
        const problem = fresh.findLast((m) => m.role === "error");
        if (problem) announce(problem.text);
        else if (fresh.some((m) => ["lead", "plan", "action"].includes(m.role))) announce("The lead answered");
      }
    } catch (err) {
      if (mine !== visit) return;
      if (!thread?.lost) announce(err.message);
      thread = { ...(thread ?? { chat: null, activity: null, messages: [], next: 0 }), lost: err.message };
    } finally {
      threadBusy = false;
    }
    renderThread();
  }

  // ---------- list ----------

  function renderList() {
    const rows = list ?? [];
    renderInto(dom.list, JSON.stringify([rows, open, listError, allowed, list === null]), () => {
      if (!allowed) return h("p", { class: "chat-empty" }, "This login can watch runs but not open chats.");
      if (list === null) return h("p", { class: "chat-empty" }, listError ?? "Loading chats");
      if (!rows.length) return h("p", { class: "chat-empty" }, listError ?? "No chats yet. Tell the lead what you want to build.");
      return [
        listError ? h("p", { class: "chat-empty" }, listError) : null,
        h(
          "ul",
          { class: "chat-rows" },
          rows.map((c) =>
            h(
              "li",
              null,
              h(
                "a",
                { class: "chat-row", href: `#chat/${c.id}`, "aria-current": c.id === open ? "true" : null, dataset: { focusKey: c.id } },
                h("span", { class: "chat-row-title" }, c.title),
                h(
                  "span",
                  { class: "chat-row-meta" },
                  c.planWaiting || c.actionWaiting
                    ? h("strong", { class: "chat-needs" }, c.planWaiting ? "Plan needs your OK" : "Needs your OK")
                    : c.busy
                      ? h("span", { class: "chat-busy" }, "Lead is working")
                      : h("span", null, c.filedAs ? `${c.filedAs}, filed` : c.kind === "general" ? "General" : (c.runId ?? "Feature")),
                  timeLabel("ago", c.updatedAt, "chat-row-time"),
                ),
              ),
            ),
          ),
        ),
      ];
    });
  }

  // ---------- thread ----------

  function runStrip() {
    const run = thread?.chat?.runId ? getRun(thread.chat.runId) : null;
    // Beside a run its steps are already on screen.
    dom.strip.hidden = !run || besideRun !== null;
    if (dom.strip.hidden) return;
    renderInto(dom.strip, JSON.stringify([run.id, run.status, run.outcome, run.iteration, run.phases.map((p) => [p.key, p.status]), run.phoneWait?.holder]), () => {
      const now = run.phases.find((p) => p.status === "running") ?? run.phases.find((p) => p.status === "failed");
      const inLine = now?.key === "walkthrough" && now.status === "running" ? phoneWaitText(run) : null;
      const word =
        run.status === "running" ? (inLine ?? now?.label ?? "Starting")
        : run.status === "done" ? (run.outcome === "ready" ? "Ready for you" : "Needs your look")
        : { queued: "Queued", failed: "Failed", blocked: "Has a question", stopped: "Stopped" }[run.status];
      return h(
        "button",
        { class: "chat-strip-btn", type: "button", dataset: { focusKey: "strip" }, onclick: () => openRun(run.id) },
        idChip(run.id),
        h("span", { class: "chat-steps", "aria-hidden": "true" }, run.phases.map((p) => h("i", { dataset: { status: p.status }, title: p.label }))),
        h("span", { class: "chat-strip-word" }, statusDot(run.status), word),
        h("span", { class: "chat-strip-open" }, "Open run", icon("chevron")),
      );
    });
  }

  const workflowOf = (plan) => library.pick(picked.get(plan.id) ?? plan.workflowId);

  function workflowChoice(plan, busy) {
    const w = workflowOf(plan);
    if (!w) return library.error ? h("p", { class: "chat-plan-error" }, library.error) : null;
    return h(
      "div",
      { class: "chat-workflow" },
      h("label", { class: "field-label", for: `workflow-${plan.id}` }, "Workflow"),
      workflowSelect({
        id: `workflow-${plan.id}`, value: w.id, disabled: Boolean(busy),
        onChange: (id) => {
          picked.set(plan.id, id);
          renderThread();
        },
      }),
      h("p", null, stepsLine(w)),
      isWalked(w) ? null : h("p", { dataset: { tone: "warn" } }, NOT_WALKED),
      sentTo(w) ? h("p", null, sentTo(w)) : null,
    );
  }

  const PLAN_ICON = { approve: "check", start: "check", file: "report" };

  function planButton(action, label, working, busy, answer) {
    // Approving files first, so the card may turn into "filed" halfway.
    const mine = busy === action || (busy === "approve" && action === "start");
    const mark = mine ? h("span", { class: "spinner", "aria-hidden": "true" }) : PLAN_ICON[action] ? icon(PLAN_ICON[action]) : null;
    const main = action === "approve" || action === "start";
    return h("button", { class: `btn ${main ? "btn-primary" : "btn-ghost"}`, type: "button", "aria-disabled": String(Boolean(busy)), dataset: { focusKey: main ? "go" : action }, onclick: answer(action) }, mark, mine ? working : label);
  }

  // How the issue will be filed, or what the tracker held once it was.
  function issueFields(plan) {
    if (plan.filedAs) return h("p", { class: "chat-plan-fields" }, h("b", null, "In the tracker"), plan.filedAs);
    if (plan.issueId || !plan.priority) return null;
    const links = plan.links ?? {};
    const linked = (ids, word) => (ids?.length ? `${word} ${ids.join(", ")}` : null);
    const parts = [
      `${plan.priority[0].toUpperCase()}${plan.priority.slice(1)} priority`,
      plan.labels?.join(", "),
      plan.project ?? "no project",
      linked(links.blockedBy, "after"),
      linked(links.blocks, "before"),
      linked(links.related, "related to"),
    ];
    return h("p", { class: "chat-plan-fields" }, h("b", null, "New issue"), parts.filter(Boolean).join(" · "));
  }

  // The filed issue, one click away wherever its number is shown.
  function issueLink(plan, focusKey, label = plan?.issueId) {
    const href = plan?.issueId ? safeUrl(plan.issueUrl) : null;
    return href ? h("a", { class: "chat-issue", href, target: "_blank", rel: "noopener noreferrer", dataset: { focusKey } }, label, icon("external")) : null;
  }

  function noteLine(text) {
    const plan = thread.chat.plan;
    const at = plan?.issueId ? text.indexOf(plan.issueId) : -1;
    const link = at < 0 ? null : issueLink(plan, `note-${at}-${text.length}`);
    return h("p", { class: "chat-line" }, link ? h("span", null, text.slice(0, at), link, text.slice(at + plan.issueId.length)) : text);
  }

  function planCard(message) {
    const plan = thread.chat.plan;
    const current = plan?.id === message.planId;
    const status = current ? plan.status : "replaced";
    const waiting = status === "waiting";
    const busy = answering?.planId === message.planId ? answering.action : null;
    const filed = status === "filed";
    const canFile = thread.chat.canFile && !plan?.issueId;
    const answer = (action) => () => void answerPlan(message.planId, action);
    return h(
      "article",
      { class: "chat-plan", dataset: { status }, "aria-label": "Plan" },
      h(
        "header",
        { class: "chat-plan-head" },
        icon("plan"),
        h("h3", null, current ? plan.title : "Earlier plan"),
        current ? h("span", { class: "badge" }, SCOPE[plan.scope] ?? plan.scope) : null,
        current && plan.issueId
          ? (issueLink(plan, "issue") ?? idChip(plan.issueId))
          : null,
      ),
      h("div", { class: "chat-md" }, renderMarkdown(message.text.replace(/\n/g, "\n\n"))),
      current ? h("details", { class: "chat-brief" }, h("summary", { dataset: { focusKey: "brief" } }, "The full plan"), // Raw, not markdown: what is approved must be shown to the letter.
        h("pre", { class: "chat-brief-text", tabindex: "0", dataset: { focusKey: "brief-text" } }, plan.brief)) : null,
      current ? issueFields(plan) : null,
      waiting || filed ? workflowChoice(plan, busy) : null,
      waiting || filed
        ? h(
            "div",
            { class: "chat-plan-foot" },
            filed ? h("p", { class: "chat-plan-state" }, PLAN_STATE.filed, " ", issueLink(plan, "issue-filed", `Open ${plan.issueId}`)) : null,
            planButton(filed ? "start" : "approve", filed ? "Start the agents" : "OK, start the agents", "Starting agents", busy, answer),
            waiting && canFile ? planButton("file", "Only file it", "Filing", busy, answer) : null,
            waiting ? planButton("decline", "Not this", "One moment", busy, answer) : null,
            planError ? h("p", { class: "chat-plan-error", role: "alert" }, settingsLinkParts(planError)) : null,
          )
        : h("p", { class: "chat-plan-state" }, PLAN_STATE[status]),
    );
  }

  function runnerRow(r, outcome) {
    const where = [r.folder && (r.inside ? `${r.folder} / ${r.inside}` : r.folder), r.detail, r.branch].filter(Boolean).join(", ");
    return h(
      "li",
      null,
      h("span", { class: "chat-runner-name mono" }, r.label),
      where ? h("span", { class: "chat-runner-where" }, where) : null,
      h(
        "span",
        { class: "chat-runner-side", dataset: { outcome: outcome ?? null } },
        outcome ? (RUNNER_OUTCOME[outcome] ?? outcome) : [r.ports.length ? `Port ${r.ports.join(", ")}` : "No port", ", up ", timeLabel("elapsed", r.startedAt)],
      ),
    );
  }

  function actionCard(message) {
    const action = thread.chat.action?.id === message.actionId ? thread.chat.action : null;
    const status = action?.status ?? "replaced";
    const busy = answering?.actionId === message.actionId ? answering.answer : null;
    const count = message.runners.length;
    const button = (answer, label, working) =>
      h(
        "button",
        { class: `btn ${answer === "approve" ? "btn-primary" : "btn-ghost"}`, type: "button", "aria-disabled": String(Boolean(busy)), dataset: { focusKey: answer }, onclick: () => void answerAction(message.actionId, answer) },
        busy === answer ? h("span", { class: "spinner", "aria-hidden": "true" }) : answer === "approve" ? icon("check") : null,
        busy === answer ? working : label,
      );
    return h(
      "article",
      { class: "chat-plan", dataset: { status }, "aria-label": "Stop runners" },
      h("header", { class: "chat-plan-head" }, icon("terminal"), h("h3", null, count === 1 ? "Stop this runner?" : `Stop these ${count} runners?`)),
      h("div", { class: "chat-md" }, renderMarkdown(message.text.replace(/\n/g, "\n\n"))),
      h("ul", { class: "chat-runners" }, message.runners.map((r) => runnerRow(r, action?.outcome?.[r.id]))),
      status === "waiting"
        ? h("div", { class: "chat-plan-foot" }, button("approve", count === 1 ? "OK, stop it" : `OK, stop ${count}`, "Stopping"), button("decline", "Not this", "One moment"), actionError ? h("p", { class: "chat-plan-error", role: "alert" }, actionError) : null)
        : h("p", { class: "chat-plan-state" }, ACTION_STATE[status]),
    );
  }

  function bubble(m) {
    if (m.role === "you") return h("div", { class: "chat-you" }, m.text);
    if (m.role === "lead") return h("div", { class: "chat-lead chat-md" }, renderMarkdown(m.text));
    if (m.role === "plan") return planCard(m);
    if (m.role === "error") return h("p", { class: "chat-line", dataset: { tone: "failed" } }, icon("alert"), m.text);
    if (m.role === "link" && CHAT_ID.test(m.chatId ?? "")) {
      return h("a", { class: "chat-link", href: `#chat/${m.chatId}`, dataset: { focusKey: m.chatId } }, icon("ask"), h("span", null, m.text), icon("chevron"));
    }
    return noteLine(m.agentText ? `${m.text} ${m.agentText}` : m.text);
  }

  function welcome() {
    if (besideRun) {
      return h("div", { class: "chat-welcome" }, h("h2", null, "Talk to the lead"), h("p", null, "Ask how it is going, or say what should be different. The lead passes it on to the agents."));
    }
    const general = kind() === "general";
    return h(
      "div",
      { class: "chat-welcome" },
      h("h2", null, general ? "Ask anything" : "What should we build?"),
      h("p", null, general ? "The lead knows the code and every run." : "Say it in your own words. The lead reads the code, asks what is open, and shows you a plan. You start the agents, or only file it for later."),
    );
  }

  const nearEnd = () => dom.log.scrollHeight - dom.log.scrollTop - dom.log.clientHeight < STICK_SLACK_PX;
  const toEnd = () => {
    dom.log.scrollTop = dom.log.scrollHeight;
    stick = true;
    dom.jump.hidden = true;
  };

  function renderThread() {
    dom.view.dataset.open = String(Boolean(open));
    dom.thread.hidden = !open;
    if (!open) return;
    const chat = thread?.chat;
    const gone = Boolean(thread?.lost && !chat);
    renderInto(dom.head, JSON.stringify([open, chat?.title]), () => [
      h("a", { class: "icon-button chat-back", href: "#chat", "aria-label": "All chats" }, icon("back")),
      h("h1", { class: "chat-title" }, chat?.title ?? (isNew() ? (kind() === "general" ? "General chat" : "New feature") : "Chat")),
    ]);
    runStrip();
    const a = thread?.activity;
    const messages = thread?.messages ?? [];
    const added = messages.length > drawn;
    for (const m of messages.slice(drawn)) {
      const slot = { plan: "chat-plan-slot", action: "chat-action-slot" }[m.role];
      const node = slot ? h("div", { class: slot }) : bubble(m);
      if (slot) node.message = m;
      dom.messages.append(node);
    }
    drawn = messages.length;
    let changed = added;
    for (const slot of dom.messages.querySelectorAll(".chat-plan-slot")) {
      const plan = chat.plan?.id === slot.message.planId ? chat.plan : null;
      const wasOpen = Boolean(slot.querySelector(".chat-brief[open]"));
      if (renderInto(slot, JSON.stringify([plan, plan && answering, plan && planError, plan && [workflowOf(plan), library.workflows, library.error]]), () => planCard(slot.message))) {
        changed = true;
        const brief = slot.querySelector(".chat-brief");
        if (brief && wasOpen) brief.open = true;
      }
    }
    for (const slot of dom.messages.querySelectorAll(".chat-action-slot")) {
      const action = chat.action?.id === slot.message.actionId ? chat.action : null;
      if (renderInto(slot, JSON.stringify([action, action && answering, action && actionError]), () => actionCard(slot.message))) changed = true;
    }
    const now = renderInto(dom.now, JSON.stringify([open, thread === null, a, thread?.lost, allowed, list === null && !listError]), () => {
      if (!allowed) return h("p", { class: "chat-line" }, "This login can watch runs but not open chats.");
      if (isNew() && !(besideRun && list === null && !listError)) return welcome();
      if (!thread) return h("p", { class: "chat-line" }, "Loading");
      return [
        a?.busy ? h("div", { class: "chat-working" }, a.text ? h("div", { class: "chat-lead chat-md" }, renderMarkdown(a.text)) : null, h("p", null, h("span", { class: "chat-pulse", "aria-hidden": "true" }), a.doing)) : null,
        thread.lost ? h("p", { class: "chat-line", dataset: { tone: "failed" } }, icon("alert"), thread.lost) : null,
      ];
    });
    if (changed || now) {
      if (stick) toEnd();
      else if (added) dom.jump.hidden = nearEnd();
    }
    dom.form.hidden = gone || !allowed;
    dom.stop.hidden = !a?.busy;
    dom.input.placeholder = isNew() && !besideRun ? (kind() === "general" ? "Ask the lead" : "Describe the feature") : "Message the lead";
    dom.send.setAttribute("aria-disabled", String(sending || !dom.input.value.trim()));
  }

  // ---------- actions ----------

  async function submit() {
    const words = dom.input.value.trim();
    if (!words || sending) return;
    sending = true;
    dom.error.textContent = "";
    renderThread();
    const from = open;
    try {
      const answer = from.startsWith("run:")
        ? await api(`/api/runs/${from.slice(4)}/chat`, { text: words })
        : isNew() ? await api("/api/chats", { kind: kind(), text: words }) : await api(`/api/chats/${open}/messages`, { text: words });
      drafts.delete(from);
      if (open === from) {
        dom.input.value = "";
        grow();
        stick = true;
      }
      if (from.startsWith("new:") && open === from) location.hash = `chat/${answer.id}`;
      if (from.startsWith("run:") && open === from) go(answer.id);
    } catch (err) {
      // The words stay in the box, so nothing typed is ever lost.
      if (open === from) dom.error.textContent = err.message;
    } finally {
      sending = false;
    }
    renderThread();
    void pollThread();
    void pollList();
  }

  async function answerPlan(planId, action) {
    if (answering) return;
    answering = { planId, action };
    planError = null;
    renderThread();
    const mine = visit;
    try {
      const { plan, runId } = await api(`/api/chats/${open}/plan`, { planId, action, workflowId: workflowOf(thread.chat.plan)?.id }, APPROVE_TIMEOUT_MS);
      if (mine === visit) thread = { ...thread, chat: { ...thread.chat, plan, runId } };
      announce({ file: `Filed as ${plan.issueId}`, decline: "Plan not approved" }[action] ?? "Agents started");
      // The buttons are gone after this; focus must not fall off the page.
      if (mine === visit) (action === "decline" ? dom.input : dom.log).focus();
    } catch (err) {
      if (mine === visit) planError = err.message;
      // The picked workflow may be gone.
      void library.load();
    } finally {
      answering = null;
    }
    renderThread();
    void pollThread();
    void pollList();
  }

  async function answerAction(actionId, answer) {
    if (answering) return;
    answering = { actionId, answer };
    actionError = null;
    renderThread();
    const mine = visit;
    try {
      const { action } = await api(`/api/chats/${open}/action`, { actionId, answer });
      if (mine === visit) {
        thread = { ...thread, chat: { ...thread.chat, action } };
        dom.input.focus({ preventScroll: true });
      }
      const left = Object.values(action.outcome ?? {}).filter((o) => o !== "stopped" && o !== "gone").length;
      announce(answer === "decline" ? "Nothing was stopped" : left ? `${left} still running` : "Stopped");
    } catch (err) {
      if (mine === visit) actionError = err.message;
    } finally {
      answering = null;
    }
    renderThread();
    void pollThread();
    void pollList();
  }

  library.listeners.add(() => visible && renderThread());

  // The box grows with the text up to the CSS maximum.
  function grow() {
    dom.input.style.height = "auto";
    dom.input.style.height = `${dom.input.scrollHeight + 2}px`;
  }

  dom.form.addEventListener("submit", (e) => {
    e.preventDefault();
    void submit();
  });
  dom.input.addEventListener("input", () => {
    if (open) drafts.set(open, dom.input.value);
    dom.error.textContent = "";
    grow();
    dom.send.setAttribute("aria-disabled", String(sending || !dom.input.value.trim()));
  });
  dom.input.addEventListener("keydown", (e) => {
    // On a phone Enter makes a new line; the button sends.
    if (e.key !== "Enter" || e.shiftKey || e.isComposing || matchMedia("(pointer: coarse)").matches) return;
    e.preventDefault();
    void submit();
  });
  dom.stop.addEventListener("click", () => void api(`/api/chats/${open}/stop`, {}).catch((err) => (dom.error.textContent = err.message)));
  dom.log.addEventListener("scroll", () => {
    stick = nearEnd();
    if (stick) dom.jump.hidden = true;
  }, { passive: true });
  dom.jump.addEventListener("click", toEnd);

  function go(next) {
    if (next === open) return;
    // Words typed before the run's chat was known belong to that chat.
    if (open?.startsWith("run:") && besideRun && !drafts.has(next)) drafts.set(next, dom.input.value);
    open = next;
    visit++;
    thread = null;
    drawn = 0;
    dom.messages.replaceChildren();
    planError = null;
    actionError = null;
    stick = true;
    dom.error.textContent = "";
    dom.input.value = drafts.get(open) ?? "";
    renderThread();
    grow();
    void pollThread();
  }

  function appear(host) {
    visible = true;
    if (dom.thread.parentElement !== host) host.append(dom.thread);
    if (!timers.length) timers.push(setInterval(pollThread, THREAD_POLL_MS));
    void pollList();
    void pollThread();
  }

  function show(target) {
    const next = target === "new" ? "new:feature" : target === "general" ? "new:general" : CHAT_ID.test(target ?? "") ? target : null;
    if (next === open && visible && !besideRun) return;
    besideRun = null;
    go(next);
    appear(dom.view);
    renderList();
    renderThread();
    grow();
    // A box that was hidden or moved forgot where it was scrolled to.
    if (stick) toEnd();
    if (isNew() && !matchMedia("(pointer: coarse)").matches) dom.input.focus();
  }

  // Called on every render of the page, so it only acts on a change.
  function showBeside(runId, host) {
    if (visible && besideRun === runId) return;
    // Leaving one run for another: its words stay with it.
    besideRun = null;
    go(chatOfRun(runId)?.id ?? `run:${runId}`);
    besideRun = runId;
    appear(host);
    renderThread();
    grow();
    if (stick) toEnd();
  }

  // For the Lead tab: what the owner would miss while looking elsewhere.
  function leadBadge(runId) {
    const c = chatOfRun(runId);
    if (!c) return null;
    if (c.leadAt && c.leadAt > (read.get(c.id) ?? "")) return { tone: "live", text: "" };
    return c.busy ? { tone: "running", text: "" } : null;
  }

  setInterval(pollList, LIST_POLL_MS);

  return {
    show,
    showBeside,
    leadBadge,
    hide() {
      visible = false;
      timers.splice(0).forEach(clearInterval);
    },
    // Runs are polled by the page; the strip follows them.
    onRuns: () => void (visible && runStrip()),
  };
}
