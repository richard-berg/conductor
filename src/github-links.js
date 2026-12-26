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
  function board(repo, number, label = "Board") {
    if (!repoPattern.test(repo) || !/^[1-9]\d*$/.test(number))
      return link(repo, "Ready issues");
    return anchor(label, "users/" + repo.split("/")[0] + "/projects/" + number);
  }
  function ready(repo, label = "Ready issues") {
    return repoPattern.test(repo)
      ? anchor(label, repo + "/issues?q=is%3Aopen+is%3Aissue+label%3Aready")
      : "Ready issues";
  }
  function source(repo, label, base, path, line) {
    if (
      !repoPattern.test(repo) ||
      !/^[0-9a-f]{40}$/.test(base) ||
      /^0+$/.test(base) ||
      typeof path !== "string" ||
      !path
        .split("/")
        .every(
          (part) => /^[\w.@+-]+$/.test(part) && part !== "." && part !== "..",
        )
    )
      return String(label);
    const hash = Number.isSafeInteger(line) && line > 0 ? "#L" + line : "";
    return anchor(
      label,
      repo +
        "/blob/" +
        base +
        "/" +
        path.split("/").map(encodeURIComponent).join("/") +
        hash,
    );
  }
  function destination(repo, ref, boardNumber) {
    const { title, pr, issue, base, details } = ref;
    if (issue) return link(repo, title, "issues", issue);
    if (pr) return link(repo, title, "pull", pr);
    if (details?.kind === "Planning")
      return boardNumber ? board(repo, boardNumber, title) : ready(repo, title);
    if (details?.source)
      return source(repo, title, base, details.source, details.line);
    const file = details?.files.find((f) => !f.created);
    if (file) return source(repo, title, base, file.path);
    return link(repo, title);
  }
  function compare(repo, base, branch) {
    if (
      !repoPattern.test(repo) ||
      !/^[0-9a-f]{40}$/.test(base) ||
      !/^[\w.-]+$/.test(branch)
    )
      return "";
    return anchor(
      "Inspect changes on " + branch,
      repo + "/compare/" + base + "..." + branch,
    );
  }
  function finding(repo, pr, kind, id) {
    const anchor = link(
      repo,
      kind === "inline"
        ? "Inline finding"
        : kind === "review"
          ? "Review"
          : "Comment",
      "pull",
      pr,
    );
    if (typeof anchor !== "string" && /^[1-9]\d*$/.test(id))
      anchor.href +=
        "#" +
        (kind === "inline"
          ? "discussion_r"
          : kind === "review"
            ? "pullrequestreview-"
            : "issuecomment-") +
        id;
    return anchor;
  }
  return { finding, link, text, board, ready, source, destination, compare };
})();
