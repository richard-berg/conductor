// Identify retired operational input without interpreting it. Never treat
// a repository path or ordinary prose about the worker / conductor as input.
const syntax =
  /(?<![\p{L}\p{M}\p{N}.\/\\%-])\/conductor[\t ]+(?:pilot[\t ]+dashboard|repair(?:[\t ]*\+1)?|review|hold|resume|approve|retry)(?![\p{L}\p{M}\p{N}\/\\%-]|\.[\p{L}\p{N}])/iu;
export function legacyInput(body?: string | null) {
  return syntax.test(body ?? "");
}
const allCommands = new RegExp(syntax.source, "giu");
export function productText(body: string) {
  return body.replace(allCommands, "");
}
export function commandOnly(body?: string | null) {
  return legacyInput(body) && !/[\p{L}\p{N}]/u.test(productText(body ?? ""));
}
