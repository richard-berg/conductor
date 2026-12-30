# Conductor

Conductor schedules isolated coding, verification and review jobs on Linux.
It tracks assignments in SQLite and coordinates delivery through GitHub.
The operator dashboard runs in a browser. No desktop application or editor
is required on the service host.

## Develop on Linux

Use a trusted checkout, the Node version in `.node-version` and the pinned
pnpm version. Start a separate [private session](docs/linux-operator-sessions.md)
for each change.

```bash
bash Start-Agent.sh --mode shell
# Inside the new checkout
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
```

Use `--mode codex` for a signed-in Linux Codex CLI. The launcher creates
a private checkout without starting a supervisor or queuing work.

## Operate a service

Use a dedicated non-root account, Linux storage, systemd and a Linux
container engine. Review the [host requirements](docs/linux-operations.md)
and [isolated release procedure](docs/linux-release.md). A new installation
starts with an empty paused queue. Keep historical state offline. Check
GitHub observations and outstanding decisions before admitting new work.
Review [trust boundaries, credentials and storage](docs/trust-and-storage.md)
before enrolling accounts.
[Read-only monitoring](docs/monitoring.md) can refresh GitHub, quota and
usage reports while STOP remains in place.

The [dashboard](http://127.0.0.1:43127/) assumes trusted loopback access.
Never expose the service port publicly. Keep credentials and private state
outside source and worker checkouts. The registered projects, account slots,
campaign cutoff and operator identity are specific to this installation.

[Operator guide](docs/operations.md) · [Architecture](ARCHITECTURE.md) ·
[Terminology](AGENTS.md#conductor-vocabulary) · [MIT license](LICENSE)
