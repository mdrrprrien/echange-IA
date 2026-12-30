const collator = new Intl.Collator("fr", { numeric: true, sensitivity: "base" });
const fold = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export function sortFiles(files, order) {
  const dated = order === "newest" || order === "oldest";
  return files.sort((a, b) => {
    const group = Number(!!b.folder) - Number(!!a.folder);
    if (group) return group;
    if (dated) {
      const known = Number(b.edited != null) - Number(a.edited != null);
      if (known) return known;
      if (a.edited != null && a.edited !== b.edited)
        return (a.edited - b.edited) * (order === "newest" ? -1 : 1);
    }
    const name = collator.compare(a.name, b.name);
    return (order === "za" ? -name : name) || collator.compare(String(a.key), String(b.key));
  });
}

// L’inventaire contient des fichiers, jamais des marqueurs de dossier.
// Regrouper uniquement sous le préfixe exact évite de confondre Son/ et Sons/.
export function folderView(files, directory, query, order) {
  const prefix = directory ? directory + "/" : "";
  const term = fold(query.trim());
  const folders = new Map(),
    rows = [];
  for (const file of files) {
    const path = typeof file.key === "string" ? file.key : "";
    if (!path.startsWith(prefix)) continue;
    if (term) {
      const text = [file.name, path, file.message && "#" + file.message].join(" ");
      if (fold(text).includes(term)) rows.push(file);
      continue;
    }
    const slash = path.indexOf("/", prefix.length);
    if (slash < 0) {
      rows.push(file);
      continue;
    }
    const location = path.slice(0, slash);
    let folder = folders.get(location);
    if (!folder) {
      folder = { folder: true, name: location.slice(prefix.length), path: location, keys: [] };
      folders.set(location, folder);
      rows.push(folder);
    }
    folder.keys.push(file.key);
    if (
      file.edited != null &&
      (folder.edited == null ||
        (order === "oldest" ? file.edited < folder.edited : file.edited > folder.edited))
    )
      folder.edited = file.edited;
  }
  return sortFiles(rows, order);
}

export const fileKeys = (row) => (row.folder ? row.keys : [row.key]);

export function setChecked(input, keys, selection) {
  let count = 0;
  for (const key of keys) if (selection.has(key)) count++;
  input.checked = count > 0 && count === keys.length;
  input.indeterminate = count > 0 && count < keys.length;
  input.disabled = keys.length === 0;
}

export function toggleFiles(keys, selection, checked) {
  for (const key of keys) {
    if (checked) selection.add(key);
    else selection.delete(key);
  }
}

// Le tri et la sélection portent aussi sur les pages qui ne sont pas encore
// affichées. Les contenus ne sont téléchargés qu’à la copie effective.
export async function inventory(request, endpoint, params, active, progress) {
  const rows = [],
    visited = new Set();
  while (active()) {
    const page = await request(endpoint + "?" + params);
    if (!active()) return null;
    rows.push(...page.items);
    progress?.(rows.length);
    if (!page.next) return rows;
    if (visited.has(page.next)) throw Error("Pagination interrompue. Actualisez le dossier.");
    visited.add(page.next);
    params.set("cursor", page.next);
  }
  return null;
}

export async function bucketInventory(request, active, progress) {
  const rows = await inventory(
    request,
    "storage",
    new URLSearchParams({ dir: "", recursive: "1" }),
    active,
    progress,
  );
  if (!rows) return null;
  const byPath = new Map();
  for (const file of rows) {
    if (!file.path || file.path.endsWith("/")) continue;
    byPath.set(file.path, { ...file, key: file.path, name: file.path.split("/").at(-1) });
  }
  return [...byPath.values()];
}
