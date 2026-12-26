# Codex launches

Through December 31, 2026, Eastern time, request Fast for every Codex model
session launched from this workspace, including manual reviews and development
jobs. Use `--service-tier fast` on the CLI or `/fast` interactively. Starting
January 1, 2027, use the default tier. Conductor applies this in `codexArgs`.

# Repository workflow

Commit verified changes locally in logical steps as you work. Stage only
files belonging to the change. Always redeploy Conductor with `./deploy.ps1`
after committing changes and verify the new release on the local dashboard.

Keep product requirements in the relevant project's issues and private
work orders in `data/manifests/`.
Keep run notes and historical inputs under ignored `data/`.
