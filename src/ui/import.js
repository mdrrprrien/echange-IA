import { sourceIcons, versionPicker, bucketInventory, fileKeys, folderView, setChecked, toggleFiles } from "./file-tree.js";

// Le formulaire ne reçoit que des extraits et les métadonnées des pièces.
// Le Worker vérifie de nouveau le projet, la borne et chaque pièce à la création.
export function initImport({ $, node, icon, date, names, request }) {
  const enabled = $("copyHistory"),
    cutoff = $("copyUntil"),
    list = $("copyFiles");
  const search = $("copySearch"),
    status = $("copyStatus");
  const choices = new Map();
  const selected = new Set(),
    groups = new Map();
  const number = $("copyNumber");
  let revision = 0,
    messages = [],
    available = [],
    loaded = false;

  const whole = $("copyWhole"),
    order = $("copySort");
  const controls = new Map();
  let directory = "",
    project,
    catalog = [],
    visibleKeys = [],
    linked = new Set();

  function summary() {
    const remote = [...selected].filter((key) => typeof key === "string").length;
    for (const [box, keys] of controls) setChecked(box, keys, selected);
    $("copyCount").textContent = selected.size + " / " + available.length + " à copier";
    $("copyAll").disabled = visibleKeys.every((key) => selected.has(key));
    $("copyAll").textContent = search.value.trim()
      ? "Tous les résultats"
      : directory
        ? "Tout ce dossier"
        : "Tout sélectionner";
    $("copyNone").disabled = !selected.size;
    $("b2").classList.toggle("needed", remote > 0);
    $("copyHelp").textContent = remote
      ? remote +
        (remote === 1 ? " fichier distant sélectionné." : " fichiers distants sélectionnés.") +
        " Seuls les chemins nécessaires seront recréés dans le stockage choisi."
      : "Cochez un dossier pour inclure ses sous-dossiers. Vous pouvez ensuite décocher des fichiers.";
  }

  function enter(path) {
    directory = path;
    search.value = "";
    renderFiles();
  }

  function renderFiles() {
    controls.clear();
    const rows = folderView(available, directory, search.value, order.value);
    visibleKeys = rows.flatMap(fileKeys);
    $("copyTrail").hidden = !directory;
    $("copyLocation").textContent = directory;
    const fragment = document.createDocumentFragment();
    for (const file of rows) {
      const row = node("div", null, "copyRow");
      const box = node("input", null);
      box.type = "checkbox";
      const keys = fileKeys(file);
      controls.set(box, keys);
      box.setAttribute("aria-label", "Sélectionner " + (file.folder ? "le dossier " : "") + file.name);
      box.onchange = () => {
        toggleFiles(keys, selected, box.checked);
        summary();
      };
      if (file.folder) {
        const open = node("button", null);
        open.type = "button";
        open.title = "Ouvrir " + file.path;
        open.append(
          sourceIcons(icon,file.sources), icon("folder"),
          node("strong", file.name),
          node("small", keys.length),
          icon("arrow"),
        );
        open.onclick = () => enter(file.path);
        row.append(box, open);
      } else {
        const label = node("label", null);
        const info = node("span", file.name);
        const source = typeof file.key === "string" ? (file.versions?.length>1 ? "Deux versions" : file.source==="github" || project.storage==="github"?"GitHub":"B2") : "Local";
        const detail = [
          file.message && "#" + file.message,
          source,
          file.size != null && Math.ceil(file.size / 1024).toLocaleString("fr-FR") + " Kio",
          file.edited != null && date(file.edited),
        ];
        info.append(node("small", detail.filter(Boolean).join(" · ")));
        if (search.value.trim() && file.path) info.append(node("small", file.path));
        label.append(box, sourceIcons(icon,file.sources), info);
        row.append(label);
        if (file.versions?.length > 1) {
          const picker = versionPicker(file,request,date,v=>{
            if (v) choices.set(file.path,v.source);
            else choices.delete(file.path);
          });
          picker.value = choices.get(file.path) || "";
          row.classList.add("chooseCopy");
          row.append(picker);
        }
      }
      fragment.append(row);
    }
    if (!rows.length) fragment.append(node("small", "Aucun fichier trouvé."));
    list.replaceChildren(fragment);
    list.scrollTop = 0;
    summary();
  }

  function range() {
    number.value = $("copyError").textContent = "";
    const only = !cutoff.value;
    const index = messages.findIndex((m) => m.id === Number(cutoff.value));
    const included = only ? messages : messages.slice(index);
    const files = new Map();
    for (const m of included) {
      for (const file of m.files) {
        if (!files.has(file.key) || file.size != null)
          files.set(file.key, { ...file, message: m.id, edited: m.time });
      }
    }
    linked = new Set(files.keys());
    for (const file of catalog) {
      const ref = files.get(file.key);
      if (ref || whole.checked) files.set(file.key, { ...ref, ...file });
    }
    for (const key of selected) if (!files.has(key)) selected.delete(key);
    available = [...files.values()];
    status.textContent = only
      ? "Fichiers seuls · Aucun message repris"
      : included.length +
        (included.length === 1 ? " message" : " messages") +
        " · Du début au #" +
        cutoff.value +
        " inclus";
    $("copyPreview").textContent = only
      ? "Les pièces locales seront jointes séparément, sans le texte d’origine."
      : date(included[0].time) + " · " + included[0].text;
    $("copyDocuments").hidden = !available.length;
    $("copyEmpty").hidden = !!available.length;
    enter("");
  }

  function clear() {
    ++revision;
    groups.clear();
    controls.clear();
    linked.clear();
    catalog = visibleKeys = [];
    whole.checked = false;
    $("copyInventoryError").textContent = "";
    number.value = $("copyError").textContent = "";
    $("b2").classList.remove("needed");
    loaded = false;
    messages = available = [];
    selected.clear();
    choices.clear();
    cutoff.replaceChildren();
    list.replaceChildren();
    status.textContent = $("copyPreview").textContent = search.value = "";
    $("copyOptions").hidden = true;
    $("copySettings").hidden = !enabled.checked;
  }

  $("refreshCopy").onclick = () => load(new Set(selected),true);
  async function load(selection,refresh = false) {
    clear();
    if (!enabled.checked) return;
    const version = revision;
    let before;
    try {
      do {
        status.textContent = "Chargement de l’historique… " + groups.size;
        const page = await request("history" + (before ? "?before=" + before : ""));
        if (version !== revision) return;
        for (const row of page.items) {
          const message = groups.get(row.message) ?? { id: row.message, files: [] };
          if (row.id === row.message) {
            message.text = row.text;
            message.author = names[row.agent] || "Activité";
            message.time = row.time;
          }
          message.files.push(...row.files);
          groups.set(message.id, message);
        }
        before = page.next;
      } while (before);
      messages = Array.from(groups.values());
      $("refreshCopy").hidden = !project.bucket;
      if (project.bucket) {
        try {
          status.textContent = "Lecture du dossier…";
          const inventory = await bucketInventory(
            request,
            () => revision === version,
            (count) => {
              status.textContent = "Lecture du dossier… " + count;
            }, project.storage, refresh,
          );
          if (revision !== version) return;
          catalog = inventory;
        } catch (error) {
          if (revision !== version) return;
          $("copyInventoryError").textContent = "Inventaire distant indisponible. " + error.message;
        }
      }
      if (!messages.length && !catalog.length) throw Error("Aucun message ou fichier disponible.");
      $("copyWholeOption").hidden = !catalog.length;
      whole.checked = !!catalog.length && (!messages.length || !!selection);
      $("copyJump").hidden = messages.length <= 10;
      const options = document.createDocumentFragment();
      for (const m of messages) {
        const option = node("option", "#" + m.id + " · " + m.author + " · " + m.text);
        option.value = m.id;
        options.append(option);
      }
      const only = node("option", "Fichiers seuls · Sans historique");
      only.value = "";
      cutoff.append(options, only);
      if (selection) {
        cutoff.value = "";
        for (const key of selection) selected.add(key);
      }
      loaded = true;
      $("copyOptions").hidden = false;
      range();
      if (selection && selected.size !== selection.size)
        $("copyError").textContent = "Des fichiers ne sont plus disponibles. Vérifiez la sélection.";
    } catch (error) {
      if (version === revision)
        status.textContent = error.message + " Décochez l’option pour continuer.";
    }
  }
  enabled.onchange = () => load();
  function jump() {
    const raw = number.value.trim().replace(/^#/, "");
    const id = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || !groups.has(id)) {
      $("copyError").textContent = "Numéro introuvable. Choisissez un message dans la liste.";
      number.focus();
      return;
    }
    cutoff.value = String(id);
    changeCutoff();
  }
  $("copyGo").onclick = jump;
  number.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      jump();
    }
  };
  function changeCutoff() {
    whole.checked = !cutoff.value && catalog.length > 0;
    range();
  }
  cutoff.onchange = changeCutoff;
  whole.onchange = range;
  order.onchange = renderFiles;
  $("copyParent").onclick = () => enter(directory.split("/").slice(0, -1).join("/"));
  $("copyRoot").onclick = () => enter("");
  search.oninput = renderFiles;
  search.onkeydown = (e) => {
    if (e.key === "Enter") e.preventDefault();
  };
  $("copyAll").onclick = () => {
    toggleFiles(visibleKeys, selected, true);
    summary();
  };
  $("copyNone").onclick = () => {
    selected.clear();
    summary();
  };

  return {
    reset(room, selection) {
      project = room;
      enabled.checked = false;
      clear();
      $("copyPanel").hidden = !project;
      $("copySource").textContent = project?.title || "";
      if (selection) {
        enabled.checked = true;
        load(selection);
      }
    },
    prepare(data) {
      if (!enabled.checked) return;
      if (!loaded) throw Error("Attendez le chargement de l’historique ou décochez sa copie.");
      if (number.value.trim())
        throw Error("Confirmez le numéro avec « Aller au message » avant de créer le projet.");
      const files = [...selected];
      if (files.some((key) => typeof key === "string") && data.storage!=="github" && !data.reuseBucket && !data.bucket?.trim()) {
        $("b2").open = true;
        throw Error(
          "Choisissez GitHub ou configurez un bucket B2 pour ces fichiers.",
        );
      }
      const through = cutoff.value ? Number(cutoff.value) : null;
      if (!through && !files.length) throw Error("Cochez au moins un fichier à copier.");
      const sources = Object.create(null);
      for (const file of catalog) {
        if (!selected.has(file.key)) continue;
        const source = file.source ?? choices.get(file.key);
        if (!source) throw Error("Choisissez la version de « "+file.path+" » dans les fichiers à copier.");
        sources[file.key] = source;
      }
      data.history = {
        sources, through,
        files: files.filter((key) => typeof key === "number" || (through && linked.has(key))),
        bucketFiles: files.filter((key) => typeof key === "string" && (!through || !linked.has(key))),
      };
    },
  };
}
