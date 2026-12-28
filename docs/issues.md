# Filing issues

The lead can file the plan as an issue in Linear. By default that issue gets a
title, the text and a label named like the scope. The `"issues"` block in
`config.json` makes every filed issue complete:

```json
"issues": {
  "template": "Agent Template",
  "status": "Backlog",
  "assignee": "me",
  "cycle": "current",
  "labels": {
    "type": ["Bug", "Feature", "Improvement"],
    "size": ["Small", "Medium", "Large"]
  }
}
```

Every key is optional.

- `template`: the name of an issue template in Linear. Its text is added to
  the end of every issue. Its status, assignee, project and priority are used
  when nothing else sets them.
- `status`: the name of the status to file in. Without it the template's
  status counts, then the team's default.
- `assignee`: `"me"` assigns the owner of the API key.
- `cycle`: `"current"` puts the issue in the cycle that is running now. It is
  looked up at the moment of filing.
- `labels`: groups of label names. The lead must pick exactly one label from
  each group, or the plan is refused.

The lead also picks a priority and a project, and names the issues the new one
is related to, waits for or holds up. It reads the open projects and the
running cycle from Linear first, and searches open, running and finished
issues for overlap. The plan card shows all of it before you say OK.

## The first comment

Put a file `issue-comment.md` next to `config.json` and its text is posted as
the first comment of every filed issue. These are filled in:

- `{{ID}}` the issue id, like `ABC-12`. `{{id}}` is the same in lower case.
- `{{NUMBER}}` only the number.
- `{{SLUG}}` a few words of the title, for a branch or folder name.
- `{{URL}}` and `{{TITLE}}`.

## The read back

After filing, crewlead reads the issue from Linear again. The chat then says
what the tracker holds, for example:

> Filed as ABC-12: Backlog · High priority · Sam · Release 2 · Cycle 3 ·
> labels WEB, Feature, Small · 2 linked · comment posted

Anything that was asked for and is not on the issue is named after "Not set".
Filing twice never makes a second issue, link or comment.

## What agents read

If your template ends issues with steps meant for people, set
`humanOnlyMarker` to the first words of that part. Agents get the issue
without it.
