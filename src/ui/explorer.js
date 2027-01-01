import { previewType } from "./formats.js";

import {
  bucketInventory, sourceIcons, sourceName, versionPicker,
  fileKeys,
  folderView,
  inventory,
  setChecked,
  sortFiles,
  toggleFiles,
} from "./file-tree.js";
const number = new Intl.NumberFormat("fr", { maximumFractionDigits: 1 });
function size(bytes) {
  const units = ["o", "Kio", "Mio", "Gio", "Tio"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return number.format(bytes) + " " + units[unit];
}

export function initExplorer({
  $,
  node,
  icon,
  request,
  scoped,
  show,
  names,
  date,
  attach,
  previewFile,
  markedText,
  create,
}) {
  const panel = $("fileManager"),
    search = $("fileSearch"),
    list = $("remote");
  const more = $("moreFiles"),
    status = $("fileStatus"),
    error = $("storageError");
  let project,
    bucket = false,
    directory = "",
    revision = 0,
    timer,
    loaded = false,
    limit = 100;
  const sort = $("fileSort"),
    selected = new Set(),
    controls = new Map();
  let forceRefresh = false;
  let entries = [],
    allKeys = [];

  function cancel() {
    clearTimeout(timer);
    revision++;
  }

  function enter(path) {
    directory = path;
    search.value = "";
    if (!loaded) return load();
    trail();
    render();
  }

  function trail() {
    const crumbs = $("crumbs");
    crumbs.replaceChildren();
    if (!bucket) return;
    const parts = directory ? directory.split("/") : [];
    $("parentFolder").disabled = !directory;
    $("parentFolder").onclick = () => enter(parts.slice(0, -1).join("/"));
    for (const [i, name] of [project.folder, ...parts].entries()) {
      const button = node("button", name);
      const path = parts.slice(0, i).join("/");
      button.title = [project.bucket, project.folder, ...parts.slice(0, i)].join("/");
      button.onclick = () => enter(path);
      if (i === parts.length) button.setAttribute("aria-current", "location");
      if (i) crumbs.append(node("span", "/"));
      else button.prepend(icon("folder"));
      crumbs.append(button);
    }
    crumbs.scrollLeft = crumbs.scrollWidth;
  }

  async function joinFile(file) {
    const {path,source} = file;
    const version = revision;
    try {
      const size = file.size ?? (await request("storage/meta?"+new URLSearchParams({path,source}))).size;
      if (revision === version) attach({path,source,size});
    } catch (e) { error.textContent = e.message; }
  }
  function row(file) {
    const parent = file.path?.split("/").slice(0, -1).join("/");
    const name = file.name || file.path.split("/").at(-1);
    const line = node("div", null, "explorerRow");
    const box = node("input", null);
    box.type = "checkbox";
    box.setAttribute("aria-label", "Sélectionner " + (file.folder ? "le dossier " : "") + name);
    const keys = fileKeys(file);
    controls.set(box, keys);
    box.onchange = () => {
      toggleFiles(keys, selected, box.checked);
      updateSelection();
    };
    line.append(box);
    if (file.sources?.length || file.source) line.append(sourceIcons(icon,file.sources ?? [file.source]));
    if (bucket && file.versions?.length > 1) {
      line.classList.add("duplicateFile");
      const content = node("div",null,"variants");
      content.append(node("strong",name));
      const actions = node("div",null,"variantActions");
      const chooser = versionPicker(file,request,date,version => {
        actions.replaceChildren();
        if (!version) return;
        const href = scoped("storage?"+new URLSearchParams({path:file.path,source:version.source}));
        const download = node("a","Télécharger · "+sourceName(version.source),"secondary");
        download.href = href;
        download.download = name;
        const join = node("button","Joindre","secondary");
        join.onclick = () => joinFile(version);
        actions.append(download,join);
        if (previewType(name)) {
          const preview = node("button","Aperçu","secondary");
          preview.onclick = () => previewFile({...version,href,name,label:name});
          actions.append(preview);
        }
      });
      content.append(chooser,actions);
      line.append(content);
      return line;
    }
    if (file.folder) {
      const open = node("button", null, "openFolder");
      open.append(icon("folder"), node("strong", name), icon("arrow"));
      open.onclick = () => enter(file.path);
      line.append(open);
      return line;
    }
    const link = node("a", null, "getFile");
    link.href = scoped(bucket ? "storage?"+new URLSearchParams({path:file.path,source:file.source}) : "files/" + file.id);
    link.download = name;
    link.title = "Télécharger " + (file.path || name);
    link.setAttribute("aria-label", link.title);
    const description = node("span", null);
    const meta = file.size == null ? [] : [size(file.size)];
    if (file.source) meta.unshift(sourceName(file.source));
    if (!bucket) meta.unshift(names[file.agent] + " · #" + file.id);
    if (file.edited != null) meta.push(date(file.edited));
    description.append(node("strong", name), node("small", meta.join(" · ")));
    const family = previewType(name)?.split("/")[0];
    link.append(icon(family || "document"), description, icon("download"));
    line.append(link);
    if (family) {
      const preview = node("button", null);
      preview.title = "Prévisualiser " + name;
      preview.setAttribute("aria-label", preview.title);
      preview.setAttribute("aria-haspopup", "dialog");
      preview.append(icon("eye"));
      preview.onclick = () =>
        previewFile({
          label: name,
          name,
          path: bucket ? file.path : null,
          source: file.source,
          id: file.id,
          href: link.href,
        });
      line.append(preview);
    }
    if (bucket || file.path) {
      const join = node("button", "Joindre", "secondary");
      join.setAttribute("aria-label", "Joindre " + name);
      join.onclick = () => joinFile(file);
      line.append(join);
    }
    if (!bucket && file.text) line.append(markedText("p", file.text, "fileNote"));
    if (bucket && search.value.trim() && parent !== directory) {
      const location = node("button", project.folder + "/" + parent, "fileLocation");
      location.prepend(icon("folder"));
      location.title = "Ouvrir le dossier contenant " + name;
      location.onclick = () => enter(parent);
      line.append(location);
    } else if (!bucket && file.path) {
      line.append(node("small", file.path, "fileLocation"));
    }
    return line;
  }

  function updateSelection() {
    for (const [input, keys] of controls) setChecked(input, keys, selected);
    setChecked($("selectFiles"), allKeys, selected);
    $("selectionBar").hidden = !selected.size;
    $("selectionCount").textContent = selected.size + (selected.size === 1 ? " fichier" : " fichiers");
    $("selectFiles").title = search.value.trim()
      ? "Sélectionner les résultats"
      : "Sélectionner tout le dossier";
    $("selectFiles").setAttribute("aria-label", $("selectFiles").title);
  }

  function render(reset = true) {
    if (reset) {
      limit = 100;
      $("fileScroll").scrollTop = 0;
    }
    const term = search.value.trim();
    const rows = bucket
      ? folderView(entries, directory, term, sort.value)
      : sortFiles(entries, sort.value);
    controls.clear();
    allKeys = [...new Set(rows.flatMap(fileKeys))];
    list.replaceChildren(...rows.slice(0, limit).map(row));
    more.hidden = limit >= rows.length;
    updateSelection();
    status.textContent =
      rows.length +
      (rows.length === 1 ? " élément" : " éléments") +
      (more.hidden ? "" : " · " + limit + " affichés");
    if (!rows.length)
      status.textContent =
        term || (!bucket && $("fileWho").value)
          ? "Aucun résultat."
          : bucket
            ? "Ce dossier est vide."
            : "Aucun fichier partagé dans la discussion.";
  }

  async function fetchPages(version) {
    if (version !== revision) return;
    const active = () => version === revision;
    const progress = (count) => {
      status.textContent = "Chargement… " + count;
    };
    try {
      const refresh = forceRefresh;
      forceRefresh = false;
      const result = bucket
        ? await bucketInventory(request, active, progress, project.storage,refresh)
        : await inventory(
            request,
            "file-list",
            new URLSearchParams({
              who: $("fileWho").value,
              q: search.value.trim(),
            }),
            active,
            progress,
          );
      if (!active()) return;
      entries = bucket ? result : result.map((f) => ({ ...f, key: f.path ?? f.id }));
      loaded = true;
      if (bucket) {
        const paths = new Set(entries.map((f) => f.key));
        for (const key of selected) if (typeof key === "string" && !paths.has(key)) selected.delete(key);
      }
      render();
    } catch (e) {
      if (!active()) return;
      status.textContent = "";
      error.textContent = e.message;
    } finally {
      if (active()) list.removeAttribute("aria-busy");
    }
  }

  function load(delay = 0) {
    cancel();
    if (panel.hidden) return;
    entries = [];
    loaded = false;
    list.replaceChildren();
    controls.clear();
    allKeys = [];
    updateSelection();
    list.setAttribute("aria-busy", "true");
    more.hidden = true;
    status.textContent = "Chargement…";
    error.textContent = "";
    $("bucketDocs").textContent=project.storage==="both"?"GitHub + B2":project.storage==="github"?"GitHub":"Bucket B2";
    $("sources").hidden = !project.bucket;
    $("folderTrail").hidden = $("addFiles").hidden = !bucket;
    $("fileFilter").hidden = bucket;
    search.placeholder = bucket ? "Nom, chemin ou extension…" : "Rechercher…";
    search.setAttribute(
      "aria-label",
      bucket
        ? "Rechercher dans ce dossier et ses sous-dossiers"
        : "Rechercher dans les fichiers de la discussion",
    );
    sort.title = bucket
      ? "Date de dépôt de la version actuelle"
      : "Date d’envoi dans la discussion";
    trail();
    const version = revision;
    timer = setTimeout(() => fetchPages(version), delay);
  }

  function select(useBucket) {
    if (useBucket !== bucket || !sort.value) sort.value = useBucket ? "az" : "newest";
    bucket = useBucket;
    $("bucketDocs").setAttribute("aria-pressed", String(bucket));
    $("sharedDocs").setAttribute("aria-pressed", String(!bucket));
    search.value = "";
    load();
  }

  function update(room, tab) {
    const changed = room?.storage !== project?.storage || room?.bucket !== project?.bucket || room?.id !== project?.id;
    project = room;
    const open = tab === "folder";
    const entering = open && panel.hidden;
    panel.hidden = !open;
    if (changed) {
      directory = "";
      selected.clear();
      $("fileWho").value = "";
      select(!!room.bucket);
    } else if (entering) load();
    else if (!open) cancel();
  }

  $("bucketDocs").onclick = () => select(true);
  $("sharedDocs").onclick = () => select(false);
  $("browse").onclick = $("chooseB2").onclick = () => {
    $("projectSheet").close();
    if (!$("uploadTarget").disabled) $("uploadTarget").value = "";
    show("folder");
    select(true);
  };
  $("addFiles").onclick = () => {
    if (!$("uploadDocs").disabled) {
      $("subfolder").value = directory;
      $("uploadStatus").textContent = "";
    }
    $("documents").showModal();
  };
  $("reloadFiles").onclick = () => {
    forceRefresh = true;
    load();
  };
  search.oninput = () => {
    if (bucket) {
      if (loaded) render();
    } else load(350);
  };
  search.onkeydown = (e) => {
    if (e.key === "Enter" && !bucket) load();
  };
  $("fileWho").onchange = () => load();
  sort.onchange = () => {
    if (loaded) render();
  };
  more.onclick = () => {
    limit += 100;
    render(false);
  };
  $("selectFiles").onchange = (e) => {
    toggleFiles(allKeys, selected, e.target.checked);
    updateSelection();
  };
  $("clearSelection").onclick = () => {
    selected.clear();
    updateSelection();
  };
  $("createFromFiles").onclick = () => create(new Set(selected));

  return {
    update,
    changed() {
      if (!panel.hidden && !bucket && !search.value && !$("fileWho").value && entries.length <= 100)
        load();
    },
    uploaded(folder, success) {
      if (success) $("documents").close();
      if (bucket && !panel.hidden) {
        directory = folder;
        search.value = "";
        load();
      }
    },
    reset() {
      cancel();
      panel.hidden = true;
      project = null;
      directory = search.value = status.textContent = error.textContent = "";
      entries = [];
      selected.clear();
      controls.clear();
      allKeys = [];
      updateSelection();
      list.replaceChildren();
      $("crumbs").replaceChildren();
    },
  };
}
