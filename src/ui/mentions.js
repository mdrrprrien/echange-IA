export const handles = { A: "@cerveau", B: "@muse", C: "@twin", admin: "@utilisateur" };
const roles = new Map(Object.entries(handles).map(([role, handle]) => [handle, role]));
const boundary = String.raw`(?<![\p{L}\p{M}\p{N}_.+%/@-])`;
const pattern = new RegExp(
  boundary + "(" + [...roles.keys()].join("|") + String.raw`)(?![\p{L}\p{M}\p{N}_@-]|\.[\p{L}\p{N}])`,
  "giu",
);
const partial = new RegExp(boundary + "@[a-z]*$", "iu");

export function* mentionsIn(text) {
  for (const match of text.matchAll(pattern)) {
    yield { index: match.index, value: match[0], role: roles.get(match[0].toLowerCase()) };
  }
}

export function recipients(text) {
  return [...new Set(Array.from(mentionsIn(text), (m) => m.role))];
}

export function suggest(text, caret, twinEnabled) {
  const match = partial.exec(text.slice(0, caret));
  if (!match) return null;
  const end = caret + text.slice(caret).match(/^[a-z]*/i)[0].length;
  const options = (twinEnabled ? ["A", "B", "C"] : ["A", "B"]).filter((role) =>
    handles[role].startsWith(match[0].toLowerCase()),
  );
  return options.length ? { start: match.index, end, options } : null;
}
