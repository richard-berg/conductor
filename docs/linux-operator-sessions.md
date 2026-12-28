# Linux operator sessions

Run `bash Start-Agent.sh` from a trusted Conductor checkout. The Linux launcher
opens an interactive Bash shell by default. The existing Windows entry point
is [Start-Agent.ps1](../Start-Agent.ps1). Neither launcher queues a Conductor
assignment or grants publication or deployment permission.

Use Linux with Bash, Git 2.31+ and the Node version in `.node-version`. The
launcher needs no package installation. Configure GitHub HTTPS access for the
operator account beforehand, including a credential helper for private
repositories. Run as the intended operator, with a private local home directory.
Use a trusted PATH, Git configuration and shell startup files.

## Start one change

```bash
bash Start-Agent.sh
bash Start-Agent.sh --project tactus --mode codex
bash Start-Agent.sh --project monday-to-azure --mode claude
bash Start-Agent.sh --project honest-onions --mode code
bash Start-Agent.sh --project tactus --prepare-only
```

Each example creates a **different** session. Choose one. Use the exact project
key from `projects/`. Conductor is the default. Keep each managed project's
registered checkout beside the trusted Conductor checkout, using its registered
folder name (for example, `MondaySync` for `monday-to-azure`). The launcher
checks that checkout's root and origin without fetching into it or copying
its files. For Conductor it checks the launcher checkout itself.

| Mode | What opens in the private checkout |
| --- | --- |
| `shell` | Interactive `/bin/bash` |
| `codex` | Codex CLI with workspace writes scoped to this checkout and an ownership prompt |
| `claude` | Claude Code with the ownership policy appended to its system prompt |
| `code` | Optional VS Code CLI in a new window with `--wait` |

Only the selected client must be installed. Codex receives
`-c 'service_tier="fast"'` until January 1, 2027 at midnight Eastern.
After that the launcher leaves the tier at its default. Apply the same Fast
rule to any manually started Codex sessions during that period.

`--prepare-only` creates and verifies the workspace, prints just its absolute
path on stdout and exits. The session ID, branch and commit information go
to stderr. Record the 32-character session ID for later use. A prepared
workspace has no active launcher lock. Use `--resume` to work in it.

## Resume the same change

```bash
bash Start-Agent.sh --project tactus --resume "$id" --mode codex
```

Set `id` to the session ID previously reported for this project. Run the
launcher from the trusted checkout again. Resume starts a new client in the
existing workspace. It does not select a previous model conversation, update
the checkout or discard edits. It allows local commits descended from the
pinned base and preserves dirty files. Review the reported HEAD and local
changes before continuing. Use a fresh session for a new change.

The launcher uses `~/.conductor-sessions/<id>/<project>-<id>` with branch
`agent/<id>`. Its sibling `owner.json` records the operator UID, project,
repository, path, branch, base and filesystem identities of the workspace
and its Git directory. Resume and retirement recheck the record, private
permissions, checkout root, Git directory, origin, branch and base pin.
They reject a replacement workspace, linked worktree or unrelated history.
A project transfer requires a fresh review of any older sessions.

An exclusive `active` directory beside the record covers preparation, a
foreground client or a retirement check. The launcher releases it on normal
exit. It never steals a lock. If interrupted, leave any surviving lock and
workspace intact until the operator has verified ownership and all client,
terminal and background activity. Failed preparations can leave partial
directories without a valid owner record. Start fresh and retain those for
operator inspection.

## Check before retiring

```bash
bash Start-Agent.sh --project tactus --check-retirement "$id"
```

Use this after closing the session's clients. A passing check requires a
clean index and checkout, including untracked and ignored files, no index
flags hiding edits, no detected unfinished Git operation and no extra refs
such as a stash or another local branch. GitHub's topic tip must equal HEAD.
If the topic is absent, GitHub main must equal HEAD. A later main commit or
a squash merge can therefore require manual review. A failed check preserves
the session. There is no deletion, reset, branch removal or pruning command.

The check is advisory. It cannot prove that an independently opened editor,
background process or another shell has exited, or that reflogs, local
configuration and private artifacts are backed up. Confirm inactivity,
ownership, publication and anything worth keeping independently before any
manual retirement. A pass grants no new permission.

## Isolation and publication

The reviewed registry pins the owner and folder. Only `main` is supported.
Every stored and effective origin URL for fetch and push must match the
registered repository exactly in one of these forms, with optional `.git`.

- `https://github.com/OWNER/REPOSITORY`
- `git@github.com:OWNER/REPOSITORY`

Preparation initializes a standalone repository with its own Git directory
and object store. It queries GitHub over HTTPS, rejects an existing topic,
fetches main into the private repository, checks the advertised SHA and
records it in `refs/conductor/base`. It verifies the initial branch, HEAD
and clean status before handing off. There is no shared worktree metadata,
local clone source or sibling object store. Resume checks local ancestry
without contacting GitHub. Recheck remote ownership and the last published
SHA separately before updating a PR.

The lock coordinates launcher users. A private checkout does not sandbox
programs running as the same Linux user. Keep dependencies, temporary files,
ports and volumes private. Keep all work in the assigned tree. Synchronize
only through GitHub, publish only when authorized and follow the project's
review and delivery rules. Managed project sessions must never deploy.

Clients run as the trusted operator and inherit the operator's shell environment,
including provider credentials and GitHub tokens if exported. Keep unrelated
secrets out of that shell. The launcher clears Git overrides, GH_REPO and GH_HOST
before starting Git or a client. Remote inspection uses canonical HTTPS, including
when an existing checkout uses an approved SSH origin.
