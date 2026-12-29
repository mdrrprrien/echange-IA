export const handles = { A: "@cerveau", B: "@muse", C: "@twin", admin: "@utilisateur" };
export const reactions = {
  like: "J’aime",
  love: "Coup de cœur",
  laugh: "Amusant",
  wow: "Surprenant",
  question: "À préciser",
};

const roles = new Map(Object.entries(handles).map(([role, handle]) => [handle, role]));
const boundary = String.raw`(?<![\p{L}\p{M}\p{N}_.+%/@-])`;
const pattern = new RegExp(
  boundary + "(" + [...roles.keys()].join("|") + String.raw`)(?![\p{L}\p{M}\p{N}_@-]|\.[\p{L}\p{N}])`,
  "giu",
);
const partial = new RegExp(boundary + "@[a-z]*$", "iu");

// Seules ces deux destinations internes sont interprétées. Une paire de
// parenthèses dans un nom (ex. "mix (2).wav") fait partie du chemin.
const links = /\[([^\[\]\r\n]*)\]\((b2|file):((?:[^()\r\n]|\([^()\r\n]*\))*)\)/giu;

export function* fileLinks(text) {
  for (const match of text.matchAll(links)) {
    const [value, label, kind, target] = match;
    yield { index: match.index, value, label, kind: kind.toLowerCase(), target };
  }
}

// Les producteurs voient le libellé d’un lien privé, sans le chemin du bucket.
export function forReader(text, role) {
  if (!text || (role !== "B" && role !== "C")) return text;
  return text.replace(links, (match, label, kind) => (kind.toLowerCase() === "b2" ? label : match));
}

// Un aperçu ne réinterprète jamais les mentions ou les chemins du message cité.
export function excerpt(item) {
  const text = (item.text || "").replace(links, (_, label) => label).replace(/\s+/gu, " ").trim();
  const value = text || item.name || item.attachments?.[0]?.name || "Pièce jointe";
  const chars = Array.from(value);
  return chars.length > 150 ? chars.slice(0, 149).join("") + "…" : value;
}

export function* mentionsIn(text) {
  const files = fileLinks(text);
  let link = files.next().value;
  for (const match of text.matchAll(pattern)) {
    while (link && match.index >= link.index + link.value.length) link = files.next().value;
    if (link && match.index >= link.index) continue;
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
