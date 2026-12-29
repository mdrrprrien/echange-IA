import { previewType } from "./formats.js";

const compare = new Intl.Collator("fr", { numeric: true, sensitivity: "base" });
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

export function initExplorer({ $, node, icon, request, scoped, show, names, date, attach, previewFile, markedText }) {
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
    cursor;
  let rows = [];

  function cancel() {
    clearTimeout(timer);
    revision++;
  }

  function enter(path) {
    directory = path;
    search.value = "";
    load();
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

  function row(file) {
    const parent = file.path?.split("/").slice(0, -1).join("/");
    const name = file.name || file.path.split("/").at(-1);
    const line = node("div", null, "explorerRow");
    if (file.folder) {
      const open = node("button", null, "openFolder");
      open.append(icon("folder"), node("strong", name), icon("arrow"));
      open.onclick = () => enter(file.path);
      line.append(open);
      return line;
    }
    const link = node("a", null, "getFile");
    link.href = scoped(bucket ? "storage?path=" + encodeURIComponent(file.path) : "files/" + file.id);
    link.download = name;
    link.title = "Télécharger " + (file.path || name);
    link.setAttribute("aria-label", link.title);
    const description = node("span", null);
    const meta = [size(file.size)];
    if (!bucket) meta.unshift(names[file.agent] + " · #" + file.id);
    if (file.edited) meta.push(date(file.edited));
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
      preview.onclick = () => previewFile({
        label: name, name, path: bucket ? file.path : null, id: file.id, href: link.href,
      });
      line.append(preview);
    }
    if (bucket || file.path) {
      const join = node("button", "Joindre", "secondary");
      join.setAttribute("aria-label", "Joindre " + name);
      join.onclick = () => attach({ path: file.path, size: file.size });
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

  function render() {
    if (bucket)
      rows.sort(
        (a, b) =>
          Number(!!b.folder) - Number(!!a.folder) ||
          compare.compare(a.path.split("/").at(-1), b.path.split("/").at(-1)),
      );
    list.replaceChildren(...rows.map(row));
    status.textContent =
      rows.length +
      (rows.length === 1 ? " élément" : " éléments") +
      (cursor ? (rows.length === 1 ? " affiché" : " affichés") : "");
    if (!rows.length && !cursor)
      status.textContent =
        search.value.trim() || (!bucket && $("fileWho").value)
          ? "Aucun résultat. Essayez un autre nom ou une extension."
          : bucket
            ? "Ce dossier est vide."
            : "Aucun fichier partagé dans la discussion.";
  }

  async function fetchPage(version) {
    if (version !== revision) return;
    error.textContent = "";
    const q = search.value.trim();
    const who = bucket ? "" : $("fileWho").value;
    const filtering = q || who;
    const start = rows.length;
    const visited = new Set();
    const params = new URLSearchParams(bucket ? { dir: directory, q } : { who, q });
    const endpoint = bucket ? "storage?" : "file-list?";
    more.hidden = true;
    list.setAttribute("aria-busy", "true");
    status.textContent = filtering ? "Recherche en cours…" : "Chargement…";
    try {
      // Une page vide ne termine pas une recherche si un curseur subsiste.
      do {
        if (visited.has(cursor)) throw Error("Pagination interrompue. Actualisez le dossier.");
        visited.add(cursor);
        if (cursor) params.set("cursor", cursor);
        const data = await request(endpoint + params);
        if (version !== revision) return;
        rows.push(...data.items);
        cursor = data.next;
        if (filtering && cursor)
          status.textContent = "Recherche en cours · " + rows.length + " résultat(s)";
      } while (filtering && cursor && rows.length - start < 100);
      render();
    } catch (e) {
      if (version !== revision) return;
      render();
      status.textContent = rows.length ? "Liste partielle" : "";
      error.textContent = e.message;
    } finally {
      if (version === revision) {
        list.removeAttribute("aria-busy");
        more.hidden = !cursor;
      }
    }
  }

  function load(delay = 0) {
    cancel();
    if (panel.hidden) return;
    cursor = null;
    rows = [];
    list.replaceChildren();
    $("fileScroll").scrollTop = 0;
    more.hidden = true;
    status.textContent = error.textContent = "";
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
    trail();
    const version = revision;
    timer = setTimeout(() => fetchPage(version), delay);
  }

  function select(useBucket) {
    bucket = useBucket;
    $("bucketDocs").setAttribute("aria-pressed", String(bucket));
    $("sharedDocs").setAttribute("aria-pressed", String(!bucket));
    search.value = "";
    load();
  }

  function update(room, tab) {
    const changed = room?.bucket !== project?.bucket || room?.id !== project?.id;
    project = room;
    const open = tab === "folder";
    const entering = open && panel.hidden;
    panel.hidden = !open;
    if (changed) {
      directory = "";
      $("fileWho").value = "";
      select(!!room.bucket);
    } else if (entering) load();
    else if (!open) cancel();
  }

  $("bucketDocs").onclick = () => select(true);
  $("sharedDocs").onclick = () => select(false);
  $("browse").onclick = $("chooseB2").onclick = () => {
    $("projectSheet").close();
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
  $("reloadFiles").onclick = () => load();
  search.oninput = () => load(350);
  search.onkeydown = (e) => {
    if (e.key === "Enter") load();
  };
  $("fileWho").onchange = () => load();
  more.onclick = () => fetchPage(revision);

  return {
    update,
    changed() {
      if (!panel.hidden && !bucket && !search.value && !$("fileWho").value && rows.length <= 100) load();
    },
    uploaded(folder, success) {
      if (success) $("documents").close();
      if (bucket && !panel.hidden) enter(folder);
    },
    reset() {
      cancel();
      panel.hidden = true;
      project = null;
      directory = search.value = status.textContent = error.textContent = "";
      rows = [];
      list.replaceChildren();
      $("crumbs").replaceChildren();
    },
  };
}
