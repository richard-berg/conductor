// Public copy is separate from private objectives, review notes and logs.
export type Publication = {
  title: string;
  summary: string;
  verification: string;
};

export function prose(
  value: unknown,
  min: number,
  max: number,
): value is string {
  return (
    typeof value === "string" &&
    value.trim() === value &&
    value.length >= min &&
    value.length <= max &&
    value.split(/\s+/).length >= 3 &&
    !/(?:\b(?:token|secret|password|private key|bearer)\s*[:=]|[A-Za-z0-9_+/=-]{36}|\x60)/i.test(
      value,
    ) &&
    !/[\p{Cc}\p{Cf}@<>#\[\]\\]|https?:|www\.|\b(?:gh[pousr]_|github_pat_|sk-)|[a-f0-9]{16}|\b(?:conductor:|board-|refresh-|maintenance-|idea-)|(?:^|\s)\/(?:home|source|mnt|users)\//iu.test(
      value,
    )
  );
}

export function issueCopy(title: string, body: string) {
  if (!prose(title, 10, 120) || !prose(body, 40, 1200))
    throw Error("Expected a standalone public issue title and description");
  return { title, body };
}

export function publication(copy?: Publication | null): Publication {
  if (!copy) throw Error("Missing public PR description");
  const { title, summary, verification } = copy;
  issueCopy(title, summary);
  if (!prose(verification, 20, 600) || summary === verification)
    throw Error("Expected a public explanation of verification");
  return { title, summary, verification };
}
