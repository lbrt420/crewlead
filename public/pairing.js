// The screen a browser sees until it is paired. The server answers 401 to
// every data request then, so there is nothing else to show.

import { h, icon } from "/ui.js";

const TIMEOUT_MS = 10_000;
const PAIR_COMMAND = "npm run pair";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

// A pasted pairing link, or the bare token from its end.
function tokenFrom(pasted) {
  const value = pasted.trim();
  try {
    return new URL(value).searchParams.get("token") ?? value;
  } catch {
    return value;
  }
}

export function setupPairing({ emptyState }) {
  const root = document.getElementById("locked");
  const body = document.getElementById("locked-body");
  const shell = document.querySelector(".shell");
  let shown = null;

  function pasteForm() {
    const input = h("input", {
      class: "search-input",
      id: "pair-input",
      type: "text",
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      maxlength: "400",
      placeholder: "Paste the pairing link",
      "aria-describedby": "pair-hint pair-error",
    });
    const error = h("p", { class: "setting-error", id: "pair-error", role: "alert" });
    const spinner = h("span", { class: "spinner", "aria-hidden": "true", hidden: true });
    const button = h("button", { class: "btn btn-primary", type: "submit" }, spinner, "Pair this browser");
    let busy = false;

    async function submit(event) {
      event.preventDefault();
      if (busy) return;
      const token = tokenFrom(input.value);
      if (!TOKEN.test(token)) {
        error.textContent = input.value.trim() ? "That is not a pairing link. Copy the whole link the command printed." : "Paste the pairing link first.";
        input.focus();
        return;
      }
      busy = true;
      button.setAttribute("aria-disabled", "true");
      spinner.hidden = false;
      error.textContent = "";
      let problem = null;
      try {
        const res = await fetch("/pair", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) problem = (await res.json().catch(() => null))?.message ?? `The server refused it (${res.status}).`;
      } catch {
        problem = "No answer from the dashboard server. Check that it is running.";
      }
      if (!problem) {
        // Every part of the page starts over with the cookie in place.
        location.reload();
        return;
      }
      busy = false;
      button.removeAttribute("aria-disabled");
      spinner.hidden = true;
      error.textContent = problem;
    }

    return h(
      "form",
      { class: "pair-form", novalidate: true, onsubmit: submit },
      h("label", { class: "setting-hint", id: "pair-hint", for: "pair-input" }, "In the home screen app a link cannot be opened. Paste it here instead."),
      h("div", { class: "pair-row" }, h("div", { class: "search" }, h("span", { class: "search-icon", "aria-hidden": "true" }, icon("key")), input), button),
      error,
    );
  }

  const SCREENS = {
    not_paired: () => {
      const screen = emptyState({
        iconName: "key",
        title: "This browser is not paired",
        body: "Run this in the crewlead folder on the computer, then open the link it prints in this browser.",
        command: PAIR_COMMAND,
      });
      screen.append(pasteForm());
      return screen;
    },
    login: () =>
      emptyState({
        iconName: "user",
        tone: "failed",
        title: "This login is not allowed",
        body: "The browser is paired, but its Tailscale login is not in ALLOWED_LOGINS. Add it to the env file in the crewlead config folder and restart the server.",
      }),
  };

  function show(reason) {
    if (shown === reason) return;
    shown = reason;
    // A modal dialog sits above everything, this screen included.
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
    body.replaceChildren(SCREENS[reason]());
    shell.inert = true;
    root.hidden = false;
  }

  function hide() {
    if (shown === null) return;
    shown = null;
    root.hidden = true;
    shell.inert = false;
    body.replaceChildren();
  }

  // Fed with the answer of the runs poll, the page's heartbeat. Returns true
  // while the page is locked.
  async function seen(res) {
    if (res.status === 401) show("not_paired");
    else if (res.status === 403) {
      const code = (await res.clone().json().catch(() => null))?.error;
      if (code === "login_not_allowed" || code === "login_missing") show("login");
      else hide();
    } else hide();
    return shown !== null;
  }

  return { seen };
}
