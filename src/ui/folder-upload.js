const enc = new TextEncoder();
const limit = 2_000_000_000;

// Les chemins relatifs fournis par le navigateur incluent le nom du dossier choisi.
function segment(name) {
  if (
    typeof name !== "string" ||
    !name ||
    name === "." ||
    name === ".." ||
    name.trim() !== name ||
    /[\\/%:?#\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name)
  )
    throw Error("Nom de fichier ou de dossier invalide · " + name);
  return name;
}

export function folderPlan(entries, directory, source) {
  if (directory) directory.split("/").forEach(segment);
  const known = new Set(),
    files = [],
    excluded = [];
  for (const { file, relative } of entries) {
    const parts = relative.split("/").map(segment);
    if (parts.length < 2 || parts.at(-1) !== file.name)
      throw Error("Le navigateur ne fournit pas l’arborescence du dossier.");
    const path = (directory ? directory + "/" : "") + relative;
    if (known.has(path)) throw Error("Destination en double · " + path);
    known.add(path);
    if (enc.encode(path).length > 850) throw Error("Chemin trop long · " + path);
    if (file.size > limit) throw Error("Ce fichier dépasse 2 Go · " + path);
    if (
      source !== "b2" &&
      (path.split("/").some((part) => /^\.(git|gitattributes|lfsconfig)$/i.test(part)) ||
        /^\.github\/workflows(?:\/|$)/i.test(path))
    ) {
      excluded.push(path);
      continue;
    }
    files.push({ path, file });
  }
  if (!files.length) throw Error("Aucun fichier à envoyer. Les dossiers vides ne sont pas stockés.");
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, excluded };
}

// Un lecteur de répertoire peut retourner plusieurs pages pour un seul dossier.
export async function collectFolder(roots) {
  const files = [];
  async function visit(entry, prefix) {
    const relative = prefix + segment(entry.name);
    if (entry.isFile) {
      const file = await new Promise((ok, fail) => entry.file(ok, fail));
      files.push({ relative, file });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const entries = await new Promise((ok, fail) => reader.readEntries(ok, fail));
        if (!entries.length) break;
        for (const child of entries) await visit(child, relative + "/");
      }
    } else throw Error("Élément illisible · " + relative);
  }
  for (const root of roots) {
    if (!root?.isDirectory) throw Error("Déposez un dossier, ou choisissez Ajouter des fichiers.");
    await visit(root, "");
  }
  return files;
}

async function stamp(project, target, files) {
  const bytes = enc.encode(
    JSON.stringify([
      project.id,
      project.storage,
      project.routing,
      target,
      files.map(({ file, path }) => [path, file.size, file.lastModified]),
    ]),
  );
  return (
    "echange-folder-" +
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) =>
      x.toString(16).padStart(2, "0"),
    ).join("")
  );
}

export function folderUploader({ $, node, project, lock, upload, uploaded, blocked, refresh }) {
  const input = $("folderInput"),
    choose = $("uploadFolder"),
    panel = $("folderReview"),
    drop = $("uploadDrop");
  const progress = $("uploadStatus"),
    start = $("folderStart"),
    cancel = $("folderCancel"),
    retry = $("folderRestart");
  let batch,
    epoch = 0,
    running = false,
    pause = false;
  function reset() {
    epoch++;
    batch = null;
    running = pause = false;
    panel.hidden = true;
    input.value = "";
    $("folderPaths").replaceChildren();
    $("folderMore").onclick = null;
    lock(false);
  }
  function record(done) {
    // Liste locale minimale. Aucun nom de fichier ou contenu n’est conservé.
    try {
      if (!done || done === batch.files.length) localStorage.removeItem(batch.key);
      else localStorage.setItem(batch.key, JSON.stringify({ done, until: Date.now() + 86400000 }));
    } catch {
      /* La reprise du fichier courant reste disponible côté serveur. */
    }
  }
  function buttons() {
    start.disabled = running;
    retry.hidden = running || !batch.done;
    start.textContent = batch.done ? "Reprendre" : "Envoyer le dossier";
    cancel.textContent = running ? "Pause après ce fichier" : "Désélectionner";
    cancel.disabled = false;
  }
  async function prepare(list) {
    if (blocked() || batch) return;
    const generation = ++epoch;
    const room = project();
    const folder = $("subfolder").value.trim().replace(/\/+$/, "");
    const target = room.storage === "both" ? $("uploadTarget").value : "";
    lock(true);
    progress.textContent = "Lecture des sous-dossiers…";
    try {
      const entries = await list();
      const { files, excluded } = folderPlan(entries, folder, target || room.storage);
      const key = await stamp(room, target, files);
      if (generation !== epoch) return;
      let done = 0;
      try {
        const saved = JSON.parse(localStorage.getItem(key));
        if (
          saved?.until > Date.now() &&
          Number.isInteger(saved.done) &&
          saved.done > 0 &&
          saved.done < files.length
        )
          done = saved.done;
      } catch {}
      batch = { files, folder, target, key, done };
      const volume = files.reduce((sum, row) => sum + row.file.size, 0);
      $("folderSummary").textContent =
        files.length +
        " fichier" +
        (files.length > 1 ? "s" : "") +
        " · " +
        (volume < 1048576
          ? Math.ceil(volume / 1024) + " Kio"
          : (volume / 1048576).toLocaleString("fr-FR", { maximumFractionDigits: 1 }) + " Mio");
      const paths = $("folderPaths");
      paths.replaceChildren(...files.slice(0, 100).map((row) => node("li", row.path)));
      const more = $("folderMore");
      let shown = 100;
      more.hidden = shown >= files.length;
      more.onclick = () => {
        paths.append(...files.slice(shown, shown + 100).map((row) => node("li", row.path)));
        shown += 100;
        more.hidden = shown >= files.length;
      };
      $("folderSkipped").textContent = excluded.length
        ? excluded.length + " chemins réservés par Git ignorés, dont " + excluded[0]
        : "";
      panel.hidden = false;
      progress.textContent = done
        ? done + "/" + files.length + " déjà déposés depuis ce navigateur."
        : "";
      $("folderBar").max = files.length;
      $("folderBar").value = done;
      buttons();
      start.focus();
    } catch (error) {
      if (generation === epoch) {
        reset();
        progress.textContent = error.message || "Impossible de lire ce dossier.";
      }
    }
  }
  async function run(restart) {
    if (!batch || running) return;
    if (restart) {
      batch.done = 0;
      record(0);
    }
    const generation = epoch;
    const { files, folder, target } = batch;
    running = true;
    pause = false;
    buttons();
    try {
      while (batch.done < files.length && !pause) {
        const { file, path } = files[batch.done];
        progress.textContent = batch.done + 1 + "/" + files.length + " · " + path;
        await upload(file, path, target);
        if (generation !== epoch) return;
        $("folderBar").value = ++batch.done;
        record(batch.done);
      }
      if (batch.done === files.length) {
        progress.textContent = "Dossier déposé.";
        reset();
        refresh();
        uploaded(folder, true);
        return;
      }
      progress.textContent = "En pause · " + batch.done + "/" + files.length + " fichiers déposés.";
    } catch (error) {
      if (generation === epoch)
        progress.textContent = "Arrêt sur " + files[batch.done].path + " · " + error.message;
    } finally {
      if (generation === epoch) {
        running = false;
        buttons();
        if (batch.done) uploaded(folder, false);
      }
    }
  }
  cancel.onclick = () => {
    if (running) {
      pause = true;
      cancel.disabled = true;
      return;
    }
    reset();
    progress.textContent = "";
  };
  start.onclick = () => run(false);
  retry.onclick = () => run(true);
  choose.onclick = () => {
    if ("webkitdirectory" in input) input.click();
    else
      progress.textContent =
        "Ce navigateur ne permet pas de choisir un dossier. Essayez le glisser-déposer sur ordinateur.";
  };
  input.onchange = () => {
    const entries = Array.from(input.files, (file) => ({ file, relative: file.webkitRelativePath }));
    input.value = "";
    if (entries.length) prepare(() => entries);
  };
  drop.ondragover = (e) => {
    e.preventDefault();
    drop.classList.add("dragging");
  };
  drop.ondragleave = () => drop.classList.remove("dragging");
  drop.ondrop = (e) => {
    e.preventDefault();
    drop.classList.remove("dragging");
    const roots = Array.from(e.dataTransfer.items, (item) => item.webkitGetAsEntry?.());
    prepare(() => collectFolder(roots));
  };
  return reset;
}
