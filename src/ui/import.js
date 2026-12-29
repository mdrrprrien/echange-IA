// Le formulaire ne reçoit que des extraits et les métadonnées des pièces.
// Le Worker vérifie de nouveau le projet, la borne et chaque pièce à la création.
export function initImport({ $, node, date, names, request }) {
  const enabled = $("copyHistory"),
    cutoff = $("copyUntil"),
    list = $("copyFiles");
  const search = $("copySearch"),
    status = $("copyStatus");
  const selected = new Set(),
    groups = new Map();
  const number = $("copyNumber");
  let revision = 0,
    messages = [],
    available = [],
    loaded = false;

  function summary() {
    const total = available.length;
    const remote = available.filter((f) => selected.has(f.key) && typeof f.key === "string").length;
    $("copyCount").textContent = selected.size + " / " + total + " à copier";
    $("copyAll").disabled = selected.size === total;
    $("copyNone").disabled = !selected.size;
    $("b2").classList.toggle("needed", remote > 0);
    $("copyHelp").textContent = remote
      ? remote + (remote === 1 ? " fichier B2 sélectionné." : " fichiers B2 sélectionnés.") +
        " Réutilisez le bucket ouvert ou configurez un autre bucket ci-dessous. La copie utilise la version actuelle des fichiers."
      : "Les pièces non sélectionnées resteront dans le projet d’origine.";
  }

  function renderFiles() {
    const term = search.value.trim().toLowerCase();
    const rows = [];
    for (const { key, name, size, message } of available) {
      const remote = typeof key === "string";
      if (term && ![name, "#" + message, remote ? key : ""].join(" ").toLowerCase().includes(term))
        continue;
      const label = node("label", null);
      const input = node("input", null);
      input.type = "checkbox";
      input.checked = selected.has(key);
      input.onchange = () => {
        if (input.checked) selected.add(key);
        else selected.delete(key);
        summary();
      };
      const info = node("span", name);
      const bytes = size == null ? "" : " · " + Math.ceil(size / 1024).toLocaleString("fr-FR") + " Kio";
      info.append(node("small", "#" + message + bytes + (remote ? " · B2 / " + key : " · Local")));
      label.append(input, info);
      rows.push(label);
    }
    const fragment = document.createDocumentFragment();
    if (!rows.length) fragment.append(node("small", "Aucun fichier trouvé."));
    for (const row of rows) fragment.append(row);
    list.replaceChildren(fragment);
    list.scrollTop = 0;
    summary();
  }

  function range() {
    number.value = $("copyError").textContent = "";
    const index = messages.findIndex((m) => m.id === Number(cutoff.value));
    const included = messages.slice(index);
    const files = new Map();
    for (const m of included) {
      for (const file of m.files) {
        if (!files.has(file.key) || file.size != null) files.set(file.key, { ...file, message: m.id });
      }
    }
    for (const key of selected) if (!files.has(key)) selected.delete(key);
    available = [...files.values()];
    status.textContent =
      included.length +
      (included.length === 1 ? " message" : " messages") +
      " · Du début au #" +
      cutoff.value +
      " inclus";
    $("copyPreview").textContent = date(included[0].time) + " · " + included[0].text;
    $("copyDocuments").hidden = !available.length;
    $("copyEmpty").hidden = !!available.length;
    search.value = "";
    search.hidden = available.length < 6;
    renderFiles();
  }

  function clear() {
    ++revision;
    groups.clear();
    number.value = $("copyError").textContent = "";
    $("b2").classList.remove("needed");
    loaded = false;
    messages = available = [];
    selected.clear();
    cutoff.replaceChildren();
    list.replaceChildren();
    status.textContent = $("copyPreview").textContent = search.value = "";
    $("copyOptions").hidden = true;
    $("copySettings").hidden = !enabled.checked;
  }

  enabled.onchange = async () => {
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
      if (!messages.length) throw Error("Le projet ouvert ne contient aucun message.");
      $("copyJump").hidden = messages.length <= 10;
      const options = document.createDocumentFragment();
      for (const m of messages) {
        const option = node("option", "#" + m.id + " · " + m.author + " · " + m.text);
        option.value = m.id;
        options.append(option);
      }
      cutoff.append(options);
      loaded = true;
      $("copyOptions").hidden = false;
      range();
    } catch (error) {
      if (version === revision)
        status.textContent = error.message + " Décochez l’option pour continuer.";
    }
  };
  function jump() {
    const raw = number.value.trim().replace(/^#/, "");
    const id = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || !groups.has(id)) {
      $("copyError").textContent = "Numéro introuvable. Choisissez un message dans la liste.";
      number.focus();
      return;
    }
    cutoff.value = String(id);
    range();
  }
  $("copyGo").onclick = jump;
  number.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      jump();
    }
  };
  cutoff.onchange = range;
  search.oninput = renderFiles;
  search.onkeydown = (e) => {
    if (e.key === "Enter") e.preventDefault();
  };
  $("copyAll").onclick = () => {
    for (const file of available) selected.add(file.key);
    renderFiles();
  };
  $("copyNone").onclick = () => {
    selected.clear();
    renderFiles();
  };

  return {
    reset(project) {
      enabled.checked = false;
      clear();
      $("copyPanel").hidden = !project;
      $("copySource").textContent = project?.title || "";
    },
    prepare(data) {
      if (!enabled.checked) return;
      if (!loaded) throw Error("Attendez le chargement de l’historique ou décochez sa copie.");
      if (number.value.trim())
        throw Error("Confirmez le numéro avec « Aller au message » avant de créer le projet.");
      const files = [...selected];
      if (files.some((key) => typeof key === "string") && !data.reuseBucket && !data.bucket?.trim()) {
        $("b2").open = true;
        throw Error(
          "Réutilisez le bucket du projet ouvert ou indiquez un autre bucket pour les fichiers B2.",
        );
      }
      data.history = { through: Number(cutoff.value), files };
    },
  };
}
