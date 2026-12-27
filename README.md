# Conductor

Conductor runs a queue of Codex jobs across GitHub repositories. A Windows
supervisor schedules work, checks changes in isolated Linux workers and
coordinates review, pull requests and delivery.

See the [Conductor vocabulary](AGENTS.md#conductor-vocabulary) for how
objectives, assignments, jobs and pull requests fit together.

## Try it locally

Use PowerShell 7.4+, Git, Node 24.21.0 (`.node-version`), pnpm and Python
on Windows. From a fresh clone, run

```powershell
pnpm install --frozen-lockfile
pnpm check
.\conductor.ps1 stop
.\conductor.ps1 status
```

This leaves dispatch paused. No credentials or running services are needed
for these checks.

## Run your own queue

Start with [the architecture](ARCHITECTURE.md) and [project adapters](docs/projects.md).
The GitHub owner (`richard-berg`), [active registrations](projects/), account
slots and campaign cutoff are specific to this installation. Adapt them
before starting the scheduler. Keep credentials and `data/` local.

Live work needs GitHub CLI, Docker with Linux containers, Codex and an
authorized Business profile. [Enroll a profile](docs/operations.md#connect-profiles),
[trial one project](docs/operations.md#onboarding-a-project) with delivery off,
then [install the supervisor](docs/operations.md#continuous-dispatch).
Open the [local dashboard](http://127.0.0.1:43127/) to follow the queue.

[Operator guide](docs/operations.md) · [MIT license](LICENSE)
