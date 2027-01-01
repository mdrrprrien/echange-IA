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
    for (const source of file.sources ?? []) {
      folder.sources ??= [];
      if (!folder.sources.includes(source)) folder.sources.push(source);
    }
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

export function sourceName(source) {
  return source === "github" ? "GitHub" : "Backblaze B2";
}

export function sourceIcons(icon, sources = []) {
  const box = document.createElement("span");
  box.className = "providerMarks";
  for (const source of ["github","b2"]) {
    if (!sources.includes(source)) continue;
    const mark = document.createElement("span");
    mark.className = "provider " + source;
    mark.title = sourceName(source);
    mark.setAttribute("role","img");
    mark.setAttribute("aria-label",mark.title);
    mark.append(icon("mark-"+source));
    box.append(mark);
  }
  return box;
}

export async function bucketInventory(request, active, progress, mode = "b2", refresh = false) {
  const byPath = new Map();
  for (const source of mode === "both" ? ["github","b2"] : [mode]) {
    const params = new URLSearchParams({ dir:"", recursive:"1", source });
    if (refresh) params.set("refresh","1");
    const rows = await inventory(request,"storage/index",params,active,progress);
    if (!rows) return null;
    for (const file of rows) {
      if (!file.path || file.path.endsWith("/")) continue;
      const path = file.path;
      const item = byPath.get(path) ?? { key:path,path,name:path.split("/").at(-1),sources:[],versions:[] };
      if (item.sources.includes(source)) continue;
      item.sources.push(source);
      item.versions.push({...file,source});
      if (item.sources.length === 1) Object.assign(item,{source,size:file.size,edited:file.edited});
      else {
        item.edited = Math.max(item.edited || 0,file.edited || 0) || null;
        delete item.source;
        delete item.size;
      }
      byPath.set(path,item);
    }
  }
  return [...byPath.values()];
}

// Les dates des doublons sont relues à l’ouverture du choix, jamais en boucle.
export function versionPicker(file, request, date, choose) {
  const menu = document.createElement("select");
  menu.className = "versionPicker";
  menu.setAttribute("aria-label","Version de "+file.name);
  menu.add(new Option("Choisir la version…",""));
  let fetched = false;
  for (const version of file.versions)
    menu.add(new Option(sourceName(version.source)+" · "+(version.edited ? date(version.edited) : "date à vérifier"),version.source));
  const refresh = async () => {
    if (fetched) return;
    fetched = true;
    await Promise.all(file.versions.map(async v => {
      try {
        const meta = await request("storage/meta?"+new URLSearchParams({source:v.source,path:file.path}));
        Object.assign(v,meta);
      } catch { fetched = false; }
    }));
    const newest = Math.max(...file.versions.map(v=>v.edited || 0));
    for (const [i,v] of file.versions.entries()) {
      const latest = file.versions.every(f=>f.edited) && v.edited === newest && file.versions.some(f=>f.edited < newest);
      menu.options[i+1].text = sourceName(v.source)+" · "+(v.edited ? date(v.edited) : "date inconnue")+
        (latest ? " · plus récent" : "");
    }
  };
  menu.onfocus = menu.onpointerenter = refresh;
  menu.onchange = () => choose(file.versions.find(v=>v.source===menu.value));
  return menu;
}
