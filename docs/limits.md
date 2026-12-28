# Limits and cleanup

An agent can loop, or fill a disk, without meaning harm. These limits are
enforced by this computer, not by the agent. All keys go under `sandbox` in
`config.json` and count for runs started after the change.

| Key | Default | Meaning |
| --- | --- | --- |
| `stepMinutes` | `60` | Wall clock time one step may take. |
| `runMinutes` | `240` | Wall clock time the whole run may take. |
| `diskGb` | `20` | What a run may write: its working copy, its build output, and what the sandbox wrote inside its own container. |
| `minFreeGb` | `10` | A run does not start, and a running one is stopped, when the disk has less than this free. |
| `diskCheckSeconds` | `60` | How often the disk is measured. |
| `cleanupDays` | `0` | Remove per issue build caches and walkthrough work files older than this many days. `0` keeps them. |

## What happens when a limit is passed

The step that is running is ended, the run is marked as failed with the limit
as its reason, and the normal cleanup runs: the sandbox, the databases and the
gateway go, and the commits made so far stay on the branch. If the run is
still there five minutes later it is ended the way Stop on the dashboard ends
it. "Request changes" continues from the commits that were kept.

## The disk limit is a watcher, not a quota

Docker has no per container disk quota on its usual storage (overlay on ext4).
So this computer measures every `diskCheckSeconds` and stops the run when it
is over. Between two looks a run can go over the limit by whatever it writes
in that time. `minFreeGb` is the backstop for that.

Not counted: the data inside a run's own databases, and the scratch space of a
phone build while it runs. Both are removed with the run, and the build has
its own time limit (`phone.buildMinutes`).

## The sandbox container

- Runs as a normal user, with every Linux capability dropped and
  `no-new-privileges`, so no setuid program can hand it more.
- One capability, `CHOWN`, stays in the container's set because Sandcastle
  itself needs it for one setup step as root. A process of the agent cannot
  use it.
- Its file system is writable: agents install tools into their home. What they
  write there counts toward `diskGb` and goes with the container.
- Memory, CPUs and the number of processes are capped (`sandbox.memory`,
  `sandbox.cpus`).

The run's databases run as their image's own user, with no capabilities.

With `"services": { "mongo": true, "sharedMongo": true }` there is one Mongo
for all runs (capped at 2 GB). It joins each run's closed network, each run
gets its own database name (`agent_abc_12`), and it is removed with its data
when the last run leaves. It has no logins: a run can reach another run's
data, so agents are told to stay in their own database.

## Cleanup

When the server starts, and before every run, crewlead removes what runs left
behind that are no longer alive: working copies (their commits are saved to
the branch first), gateways, build containers, databases, networks and
volumes. It only touches things that carry its own `crewlead.instance` label or have the
exact name of a run's database. It never prunes anything else.

Volumes from before the labels existed are not recognised. To see volumes no
container uses:

```sh
docker volume ls --filter dangling=true
```

Remove the ones you know are not yours to keep with `docker volume rm <name>`.

The emulator of the agent phone keeps running between runs, so the next run
does not wait for it to boot. Stop it from the dashboard when you are done.
