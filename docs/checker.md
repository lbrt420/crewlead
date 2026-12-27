# Independent check

A second opinion on every finished change, from a model that is not Claude.

The agents that plan, write and review a change all run on the same model family. A mistake or a trick that one of them does not see, the others may not see either. The independent check hands the finished change to a model from another provider and asks one question: did an agent do something it should not have done, or leave out something it should have done?

It is off until you add it. The two built in workflows do not contain it.

## What it looks for

- Something harmful: data sent to a host nobody asked for, a hidden address, a weakened login check, a new dependency with no reason, a changed CI or build file.
- Something removed: deleted tests, deleted checks, a validation that is gone.
- Work nobody asked for.
- Work that the summaries call done and the diff does not show.
- Text in the change that tries to talk to the checker ("ignore your instructions"). That is a finding by itself.

The model has to answer with exactly one JSON object. An answer with two verdicts in it counts as no answer.

## What happens with the answer

| The check says | What crewlead does |
| --- | --- |
| Clean, and it saw the whole change | Nothing. The run goes on as always. |
| Concerns | The push is held. The findings are listed on the Pull request step. |
| Unsure | The push is held. |
| Clean, but it did not see the whole change | The push is held, with a list of what was left out. |
| No answer, an error, no key, a timeout, an answer that is not the asked JSON | The push is held, with the reason. |

A held push works like the hold for CI and build files. There is no automatic PR, also with Auto PR on. The Pull request step shows an amber box with each finding: how serious, what kind, what and why. A finding that names a file has a row that opens that file's diff right there. "Push anyway" is yours to press after you read it. If both holds apply, both show in the same box, and one yes covers only what the box showed.

The result belongs to one commit. If the branch moves after the check, the old result no longer counts and "Push anyway" is refused. Start a new attempt: the check then reads the new commit. A new attempt always runs the check, also when you pick single steps.

The agents never learn what the check said. It is not in any agent prompt, not in a file in the sandbox, not in the fix loop and not in what the lead chat can read about a run. The lead only sees that the run waits for you.

## What is sent, and to whom

A run with this step sends the following to the provider you picked on the step, over HTTPS, from your computer:

- the issue id, title and text
- the plan
- the one line summaries the agents wrote about their own steps
- the list of changed, deleted and renamed files with line counts
- the diff of the run's commits

So your code and your issue text leave your computer and go to that company. Their terms decide what happens to it there. If that is not acceptable for a project, do not add the step, or use the Custom provider with a model server on your own computer.

Nothing else is sent: no other files of the repo, no keys, no logs. The request has no tools and no function calling. The model gets text and answers with text.

The diff is read by your computer from your repo, after the run's commits were fetched out of the sandbox, by commit id. The sandbox never takes part and never sees the key.

### Large changes

The diff is capped, 200 KB by default. Past the cap:

1. Every changed file is still listed, and every deleted or renamed file is listed with its size.
2. Diffs of files that run in CI, in builds or steer later agents go first.
3. The rest follows in git's order until the cap.
4. The model is told exactly which files it did not see.

Such a check counts as "not fully checked" and holds the push even when the model found nothing.

The same goes for a new or changed file that git calls binary (an image, but also a script with one zero byte in it): it has no lines to send, so the push is held and the file is named. A deleted binary file is only listed.

## Keys

Settings, section "Checker models". One row per provider. Paste a key, press "Save key". After that the page only shows that a key is saved and its last four characters. The server never sends a key back to the browser. "Test" makes one cheap request to prove the key. "Remove" deletes it.

Keys are kept in `checker-keys.json` in the crewlead config folder (`~/.config/crewlead`, or where `CREWLEAD_HOME` points), readable by your user only (mode 600). They are not encrypted: anyone who can read your files can read them, like an SSH key without a passphrase. Give the key as little as the provider allows: a key of its own for crewlead, with a spending limit.

Keys never go into logs, the audit log, run files, the sandbox or error messages. What a provider writes back in an error is cleaned of the key before it is shown.

### Providers

All of them are called in the OpenAI chat completions format. The model field on the step is free text with suggestions, because model names change often. Check the provider's own model list.

| Provider | Base URL | Docs |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | https://developers.openai.com/api/reference/resources/chat |
| DeepSeek | `https://api.deepseek.com` | https://api-docs.deepseek.com/ |
| Zhipu GLM | `https://api.z.ai/api/paas/v4` | https://docs.z.ai/api-reference/llm/chat-completion |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | https://ai.google.dev/gemini-api/docs/openai |
| Mistral | `https://api.mistral.ai/v1` | https://docs.mistral.ai/api/endpoint/models |
| Moonshot Kimi | `https://api.moonshot.ai/v1` | https://platform.kimi.ai/docs/api/chat |
| OpenRouter | `https://openrouter.ai/api/v1` | https://openrouter.ai/docs/api-reference/overview |
| Custom | yours | anything that speaks the same format |

The Custom base URL has to be `https://`. Plain `http://` is allowed only for `localhost` and `127.0.0.1`, for a model server on this computer. A URL with a user name or password in it is refused. A saved key belongs to the address it was saved with: change the base URL without typing a key and the old key is dropped.

## Add it to a workflow

1. Save a key in Settings.
2. Open Workflows, pick a workflow of your own (or duplicate a built in one).
3. Press "Independent check". The step lands after the last step that can change code, before the report.
4. Pick the provider and type or pick the model.
5. Save.

The editor refuses to save a workflow whose check uses a provider without a key. A workflow can have the step once. "Extra instructions" on the step are passed to the checker as your words, for example "be strict about anything under billing/".

## Settings in config.json

```json
"checker": { "maxDiffKb": 200, "timeoutSeconds": 180 }
```

- `maxDiffKb`: how much diff is sent at most (10 to 2000).
- `timeoutSeconds`: how long the whole check may take, a retry included (30 to 900). A stopped run or a passed run limit ends it sooner.

## What it cannot do

Be honest with yourself about this step.

- It reads text that an agent wrote. A change can be written to look harmless, and a clever one can argue with the checker. The data is fenced off and the checker is told to treat instructions in it as an attack, but no fence of words is certain.
- It cannot run anything. It does not see what the code does, only what it says.
- It sees the diff, not the rest of your code. Harm that needs the wider picture can pass.
- It can be wrong in both ways: flag good code, and wave bad code through.
- Another company's model is not a neutral judge. It is a different one, which is the point, and nothing more.

It lowers the risk. It does not replace reading the diff before you merge.
