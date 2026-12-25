// Build anchors only for GitHub. Untrusted titles and report text stay text nodes.
const github = (() => {
  const root = "https://github.com/";
  const repoPattern = /^[\w-]+\/[\w-][\w.-]*$/;
  function anchor(label, path) {
    const a = document.createElement("a");
    a.textContent = label;
    a.href = root + path;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  }
  function link(repo, label, kind, id) {
    if (!repoPattern.test(repo)) return String(label);
    if (!kind) return anchor(label, repo);
    if (
      kind === "commit"
        ? !/^[0-9a-f]{7,40}$/i.test(id) || /^0+$/.test(id)
        : !["issues", "pull"].includes(kind) || !/^[1-9]\d*$/.test(id)
    )
      return String(label);
    return anchor(label, repo + "/" + kind + "/" + id);
  }
  function text(repo, raw) {
    const fragment = document.createDocumentFragment();
    const value = String(raw);
    const token =
      /https:\/\/github\.com\/([\w-]+\/[\w-][\w.-]*)\/(pull|issues|commit)\/([0-9a-f]+)\b|(?<![\w/])(?:(PR|pull request|issue)\s*)?(?:([\w-]+\/[\w-][\w.-]*))?#([1-9]\d*)\b/gi;
    let offset = 0;
    for (const m of value.matchAll(token)) {
      fragment.append(value.slice(offset, m.index));
      const [, full, kind, id, prefix, qualified, number] = m;
      const type =
        kind?.toLowerCase() ?? (/^p/i.test(prefix) ? "pull" : "issues");
      fragment.append(
        link(full || qualified || repo, m[0], type, id || number),
      );
      offset = m.index + m[0].length;
    }
    fragment.append(value.slice(offset));
    return fragment;
  }
  function board(repo, number) {
    if (!repoPattern.test(repo) || !/^[1-9]\d*$/.test(number))
      return link(repo, "Ready issues");
    return anchor(
      "Board",
      "users/" + repo.split("/")[0] + "/projects/" + number,
    );
  }
  function ready(repo) {
    return repoPattern.test(repo)
      ? anchor(
          "Ready issues",
          repo + "/issues?q=is%3Aopen+is%3Aissue+label%3Aready",
        )
      : "Ready issues";
  }
  return { link, text, board, ready };
})();
