# Offline Linux lifecycle check

From a reviewed Conductor checkout on a native Linux filesystem, run
`node validation/linux-smoke.mjs sha256:IMAGE_ID`. Supply the full local ID of
a reviewed Beancount pytest worker image. Inspect it with
`docker image inspect conductor-beancount-household:REVISION --format '{{.Id}}'`.
Use the pinned Node, Git, tar, PowerShell Core 7.4+, the Dev Container CLI and
a local Linux Docker engine. Run with a trusted Linux PATH and private TMPDIR.

This explicit integration check needs Docker privileges. Keep it out of untrusted
PR jobs. It creates a random synthetic Git commit, gives the local image a unique
temporary tag for that commit, then removes the tag. The fixture uses a private
home and selected installation, SQLite, loopback port and two networkless
containers. It passes only after 150 failing cases become 150 passing cases in
a fresh verifier and restart preserves the exact snapshot and queued review.

The fixture supplies synthetic quota and an explicit deterministic edit. It
runs the scheduler through the supervisor module without the installed service
launcher. The disposable dashboard requests an ephemeral port. The clock is
fixed within the dispatch window. Only the test driver can claim the single
build, with the scheduler stopped. The scheduler starts paused each time.
No approval, publication, real host restart or credential enrollment is tested.
A hard kill of the driver can bypass cleanup. Inspect only its private directory,
fixture tag and matching session IDs before reclaiming anything.
