// The lead in demo mode: a script, no Claude and no agents.

import type { TurnInput } from "./engine.mts";
import { callTool, type runSummary, type ToolDeps } from "./tools.mts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function demoLead(deps: ToolDeps, { chat, prompt, turn }: TurnInput): Promise<string> {
  const lastLine = prompt.split("\n").at(-1) ?? "";
  turn.doing = "Reading web/shelf.tsx";
  await wait(1200);
  if (chat.kind === "general" && /runner/i.test(prompt)) {
    const idle = (await deps.runners()).runners.filter((r) => r.kind !== "emulator" && !r.ports.includes(3000));
    if (!idle.length) return "Only the shop on port 3000 and the emulator are left. I would keep those.";
    await callTool(deps, chat.id, "propose_stop_runners", { runner_ids: idle.map((r) => r.id), reason: "These have been up the longest and nothing seems to use them." });
    return "I would stop these and keep the shop on port 3000. Nothing stops before your OK.";
  }
  if (chat.kind === "general") return "This is the demo, so I only have one answer. On a real project I can explain the code, tell you how runs are going, or open a feature chat.";
  if (chat.runId && !chat.plan) {
    // Our own tool's answer from the line before, so its shape is known.
    const run = JSON.parse(await callTool(deps, chat.id, "run_status", {})) as ReturnType<typeof runSummary>;
    if (run.status !== "running") return `The agents are ${run.status}. The Report tab has what they built. Tell me what should be different and I start another attempt.`;
    if (/\?/.test(lastLine)) return `Going well. They are on **${run.steps.find((s) => s.status === "running")?.step ?? "the first step"}** now, and nothing needs you.`;
    await callTool(deps, chat.id, "note_to_agents", { text: lastLine });
    return "Passed on. The next step that starts reads it, not the one working now.";
  }
  if (chat.plan?.status === "approved") return "The agents are on it. I will tell you when they finish or get stuck.";
  if (chat.delivered <= 1) {
    return "I looked at the shelf page. It has no sorting yet, and the genre filter keeps its choice in the URL.\n\nShould sorting work the same way? I recommend yes, so a shared link keeps the order.";
  }
  turn.doing = "Writing the plan";
  await wait(600);
  await callTool(deps, chat.id, "propose_plan", {
    title: "Sort the shelf",
    scope: "web",
    summary: "Add a sort menu next to the genre filter.\nOptions: newest, title, price.\nThe choice stays in the URL.",
    brief: "## Goal\nReaders can sort the shelf by newest, title or price.\n\n## Decisions\n- The choice is kept in the URL.\n- Newest is the default.\n\n## Done when\n- A shared link opens with the same order.",
  });
  return "Here is the plan. Start the agents, or only file it for later.";
}
