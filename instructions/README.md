# Local compatibility guides

Two legacy integrations use operator-reviewed replacements for older
upstream guides. Keep these files local. Each registration pins the original
guide and its replacement (`scoped` and `scopedSha256`). The worker accepts
the replacement directly if it has already landed upstream. Otherwise it
requires both the original pin and the matching local file here.

New projects use their own reviewed, pinned Markdown directly.
