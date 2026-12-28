import { handles, suggest } from "./mentions.js";

const MiB = 1024 * 1024;

export function attachMentions(draft, menu, node, getProject) {
  draft.setAttribute("aria-controls", menu.id);
  draft.setAttribute("aria-autocomplete", "list");
  draft.setAttribute("aria-haspopup", "listbox");
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", "Mentionner un agent");
  menu.hidden = true;
  const descriptions = { A: "Coordination", B: "Images, vidéo, audio", C: "Son, images, vidéo" };
  let match,
    selected = 0;

  function closeMenu() {
    menu.hidden = true;
    draft.removeAttribute("aria-activedescendant");
    match = null;
  }

  function select(index) {
    selected = (index + match.options.length) % match.options.length;
    for (const [i, row] of Array.from(menu.children).entries())
      row.setAttribute("aria-selected", String(i === selected));
    const active = menu.children[selected];
    draft.setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  }

  function insert(role) {
    const { start, end } = match;
    const space = /[\s,.:;!?)]/.test(draft.value[end] || "") ? "" : " ";
    const value = handles[role] + space;
    if (draft.value.length + value.length - end + start > draft.maxLength) {
      draft.setCustomValidity("Le message est trop long pour ajouter cette mention.");
      draft.reportValidity();
      draft.setCustomValidity("");
      return;
    }
    draft.setRangeText(value, start, end, "end");
    draft.dispatchEvent(new Event("input", { bubbles: true }));
    closeMenu();
    draft.focus();
  }

  function complete() {
    const room = getProject();
    match =
      draft.selectionStart === draft.selectionEnd &&
      suggest(draft.value, draft.selectionStart, room?.twinEnabled);
    if (!match) return closeMenu();
    menu.replaceChildren(
      ...match.options.map((role, i) => {
        const row = node("div", null, "suggestion");
        row.id = menu.id + "-" + role;
        row.setAttribute("role", "option");
        const stopped = role === "B" ? room.watchStopped : role === "C" && room.twinStopped;
        const badge = node("span", role, "avatar " + role);
        badge.setAttribute("aria-hidden", "true");
        row.append(
          badge,
          node("strong", handles[role]),
          node("small", stopped ? "Veille arrêtée" : descriptions[role]),
        );
        row.onpointerdown = (e) => e.preventDefault();
        row.onpointermove = () => select(i);
        row.onclick = () => insert(role);
        return row;
      }),
    );
    menu.hidden = false;
    select(0);
  }

  draft.addEventListener("input", complete);
  draft.onblur = closeMenu;
  draft.onclick = complete;
  draft.onkeyup = (e) => {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) complete();
  };
  draft.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (match && !e.shiftKey && ["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(e.key)) {
      e.preventDefault();
      if (e.key === "Escape") closeMenu();
      else if (e.key === "ArrowUp" || e.key === "ArrowDown")
        select(selected + (e.key === "ArrowUp" ? -1 : 1));
      else insert(match.options[selected]);
    }
  });
  return {
    closeMenu,
    refresh: () => {
      if (match) complete();
    },
  };
}

export function initComposer({ $, node, icon, request, scoped, show, sent }) {
  let queue = [], sending = false, uploading = false, linked = false;
  let generation = 0, listing = 0;
  const draft = $("draft"), status = $("sendStatus"), remote = $("remote");

  let room;
  const picker = attachMentions(draft, $("suggestions"), node, () => room);
  function update(project, tab) {
    const changed = room?.twinEnabled !== project?.twinEnabled ||
      room?.watchStopped !== project?.watchStopped || room?.twinStopped !== project?.twinStopped;
    room = project;
    if (tab !== "chat") picker.closeMenu();
    else if (changed) picker.refresh();
    linked = !!project?.bucket;
    $("composer").hidden = tab !== "chat";
    $("chooseB2").hidden = !linked;
    $("attach").title = "Joindre jusqu’à 5 fichiers · " + (linked ? "90 Mio chacun avec B2" : "1 Mio chacun");
    $("bucketDocs").hidden = tab !== "folder" || !linked;
    $("storageFolder").textContent = linked ? project.bucket + " / " + project.folder + "/" : "";
  }

  function enableSend() {
    $("send").disabled = sending || (!draft.value.trim() && !queue.length);
  }

  function renderQueue() {
    $("queued").replaceChildren();
    for (const part of queue) {
      const button = node("button", null);
      button.type = "button";
      button.disabled = sending;
      button.title = "Retirer " + (part.path || part.name);
      button.setAttribute("aria-label", button.title);
      const label = (part.path || part.size > MiB ? "B2 · " : "") + part.name;
      button.append(node("span", label), icon("cancel"));
      button.onclick = () => {
        queue = queue.filter(p => p !== part);
        status.textContent = "";
        renderQueue();
      };
      $("queued").append(button);
    }
    draft.disabled = $("attach").disabled = $("chooseB2").disabled = sending;
    enableSend();
  }

  function reset() {
    generation++;
    listing++;
    sending = uploading = false;
    queue = [];
    $("composer").reset();
    $("documentsInput").value = $("subfolder").value = "";
    $("uploadDocs").disabled = $("subfolder").disabled = false;
    status.textContent = $("storageError").textContent = $("uploadStatus").textContent = "";
    update(null, "");
    renderQueue();
  }

  function validate(file) {
    if (!file.size) throw Error(file.name + " est vide.");
    if (file.size > 90 * MiB) throw Error(file.name + " dépasse 90 Mio.");
  }

  async function upload(file, path, version) {
    validate(file);
    // Empreinte de contenu exigée par l’API native B2.
    const hash = await crypto.subtle.digest("SHA-1", await file.arrayBuffer());
    if (version !== generation) return;
    const sha = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
    return request("storage?path=" + encodeURIComponent(path), "POST", file, {
      "Content-Type": "application/octet-stream", "X-Content-Sha1": sha,
    });
  }

  $("attach").onclick = () => $("attachments").click();
  $("attachments").onchange = e => {
    const files = Array.from(e.target.files);
    e.target.value = "";
    try {
      if (files.length + queue.length > 5) throw Error("Cinq pièces jointes maximum par message.");
      for (const file of files) {
        validate(file);
        if (file.size <= MiB && file.name.trim().length > 150)
          throw Error("Le nom d’une pièce jointe locale est limité à 150 caractères.");
        if (!linked && file.size > MiB) throw Error("Liez un bucket B2 pour dépasser 1 Mio par fichier.");
      }
      for (const file of files) queue.push({ file, name: file.name, size: file.size });
      status.textContent = files.some(f => f.size > MiB) ? "Les fichiers de plus de 1 Mio seront déposés dans B2 à l’envoi." : "";
      renderQueue();
      draft.focus();
    } catch (error) {
      status.textContent = error.message;
    }
  };

  draft.oninput = enableSend;
  draft.onkeydown = e => {
    if (e.defaultPrevented) return;
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!$("send").disabled) $("composer").requestSubmit();
    }
  };
  $("composer").onsubmit = async e => {
    e.preventDefault();
    if ($("send").disabled) return;
    picker.closeMenu();
    const version = generation;
    sending = true;
    renderQueue();
    try {
      const body = new FormData();
      body.set("text", draft.value);
      const storage = [];
      for (const part of queue) {
        if (part.file && part.size > MiB) {
          status.textContent = "Dépôt B2 de " + part.name + "…";
          const path = "discussion/" + crypto.randomUUID() + "/" + part.name;
          const saved = await upload(part.file, path, version);
          if (version !== generation) return;
          // Une nouvelle tentative après un échec réutilise le dépôt réussi.
          part.path = saved.path;
          delete part.file;
        }
        if (part.path) storage.push({ path: part.path, size: part.size });
        else body.append("file", part.file);
      }
      body.set("storage", JSON.stringify(storage));
      status.textContent = "Envoi…";
      await request("messages", "POST", body);
      if (version !== generation) return;
      queue = [];
      draft.value = status.textContent = "";
      sent();
    } catch (error) {
      if (version === generation) {
        status.textContent = error.message + (queue.some(p => p.path) ?
          " Les documents déjà déposés restent disponibles dans B2." : "");
      }
    } finally {
      if (version === generation) {
        sending = false;
        renderQueue();
        if (!$("composer").hidden && !$("documents").open) draft.focus();
      }
    }
  };

  function attachRemote(file) {
    if (sending || queue.length >= 5 || queue.some(p => p.path === file.path)) {
      $("storageError").textContent = sending ? "Un envoi est en cours." :
        queue.length >= 5 ? "Cinq pièces jointes maximum par message." : "Document déjà joint.";
      return;
    }
    queue.push({ ...file, name: file.path.split("/").at(-1) });
    $("documents").close();
    show("chat");
    status.textContent = "";
    renderQueue();
    draft.focus();
  }

  async function browse(cursor) {
    const version = ++listing;
    if (!cursor) remote.replaceChildren();
    $("storageError").textContent = "";
    try {
      const data = await request("storage" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
      if (version !== listing) return;
      remote.querySelector(".more")?.remove();
      for (const f of data.items) {
        const row = node("div", null, "stored");
        const a = node("a", null, "fileRow");
        a.href = scoped("storage?path=" + encodeURIComponent(f.path));
        a.download = f.path.split("/").at(-1);
        a.append(node("span", f.path), node("small", Math.ceil(f.size / 1024) + " Kio"), icon("download"));
        const attach = node("button", "Joindre", "secondary");
        attach.onclick = () => attachRemote(f);
        row.append(a, attach);
        remote.append(row);
      }
      if (data.next) {
        const more = node("button", "Afficher la suite", "more");
        more.onclick = () => browse(data.next);
        remote.append(more);
      } else if (!remote.children.length) remote.append(node("p", "Le dossier est vide."));
    } catch (error) {
      if (version === listing) $("storageError").textContent = error.message;
    }
  }
  $("browse").onclick = $("bucketDocs").onclick = $("chooseB2").onclick = () => {
    $("projectSheet").close();
    $("documents").showModal();
    $("documents").scrollTop = 0;
    browse();
  };
  $("uploadDocs").onclick = () => $("documentsInput").click();
  $("documentsInput").onchange = async e => {
    const files = Array.from(e.target.files);
    e.target.value = "";
    if (!files.length || uploading) return;
    const version = generation;
    const folder = $("subfolder").value.trim().replace(/\/+$/, "");
    const progress = $("uploadStatus");
    uploading = $("uploadDocs").disabled = $("subfolder").disabled = true;
    let done = 0;
    try {
      for (const file of files) {
        progress.textContent = "Dépôt " + (done + 1) + "/" + files.length + " · " + file.name + "…";
        await upload(file, (folder ? folder + "/" : "") + file.name, version);
        if (version !== generation) return;
        done++;
      }
      progress.textContent = done === 1 ? "Document déposé." : done + " documents déposés.";
    } catch (error) {
      if (version === generation) progress.textContent = done + "/" + files.length + " · " + error.message;
    } finally {
      if (version === generation) {
        uploading = $("uploadDocs").disabled = $("subfolder").disabled = false;
        if (done) browse();
      }
    }
  };
  return { update, reset };
}
