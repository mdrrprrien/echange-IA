import { excerpt, handles, suggest } from "./mentions.js";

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

export function initComposer({ $, node, icon, request, show, sent, uploaded, names, githubAccess }) {
  let queue = [], sending = false, uploading = false, linked = false;
  let generation = 0;
  const draft = $("draft"), status = $("sendStatus");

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
    $("attach").title = "Joindre jusqu’à 5 fichiers · " + (linked ? "2 Go chacun" : "1 Mio chacun");
    $("uploadTargetLabel").hidden = project?.storage !== "both";
    $("storageFolder").textContent = project?.storage === "both" ? "GitHub + B2 · "+project.folder+"/" : linked ? (project.storage==="github"?"GitHub":project.bucket) + " / " + project.folder + "/" : "";
  }

  let quote = null, lookup = 0;
  function enableSend() {
    $("send").disabled = sending || quote === "pending" || (!draft.value.trim() && !queue.length);
  }

  function reply(item) {
    if (sending && item) return;
    lookup++;
    quote = item;
    $("replyDraft").hidden = !item;
    $("replyAuthor").textContent = item ? "Réponse à " + names[item.agent] + " · #" + item.id : "";
    $("replyText").textContent = item ? excerpt(item) : "";
    enableSend();
    if (item) draft.focus();
  }
  $("cancelReply").onclick = () => {
    reply(null);
    draft.focus();
  };
  async function byNumber(number) {
    const serial = ++lookup;
    quote = "pending";
    $("replyDraft").hidden = false;
    $("replyAuthor").textContent = "Message #" + number;
    $("replyText").textContent = "Recherche…";
    enableSend();
    try {
      const result = await request("events?event=" + number);
      if (serial === lookup) reply(result.items[0]);
    } catch (error) {
      if (serial === lookup) $("replyText").textContent = error.message + " Retirez cette citation pour continuer.";
    }
  }

  function destinationPicker(part) {
    if (!part.file || room?.storage !== "both") return null;
    const select = node("select", null, "attachmentTarget");
    select.setAttribute("aria-label", "Destination de " + part.name);
    select.append(new Option("Règle du projet", ""), new Option("GitHub", "github"), new Option("Backblaze B2", "b2"));
    select.value = part.source || "";
    select.onchange = () => { part.source = select.value || undefined; };
    return select;
  }

  function renderQueue() {
    $("queued").replaceChildren();
    for (const part of queue) {
      const button = node("button", null);
      button.type = "button";
      button.disabled = sending;
      button.title = "Retirer " + (part.path || part.name);
      button.setAttribute("aria-label", button.title);
      const label = (part.path || linked ? "Projet · " : "") + part.name;
      button.append(node("span", label), icon("cancel"));
      button.onclick = () => {
        queue = queue.filter(p => p !== part);
        status.textContent = "";
        renderQueue();
      };
      $("queued").append(button);
      const select = destinationPicker(part);
      if (select) {
        select.disabled = sending;
        $("queued").append(select);
      }
    }
    $("cancelReply").disabled = sending;
    draft.disabled = $("attach").disabled = $("chooseB2").disabled = sending;
    enableSend();
  }

  function reset() {
    generation++;
    sending = uploading = false;
    queue = [];
    reply(null);
    $("composer").reset();
    $("documentsInput").value = $("subfolder").value = "";
    $("uploadDocs").disabled = $("subfolder").disabled = false;
    status.textContent = $("storageError").textContent = $("uploadStatus").textContent = "";
    update(null, "");
    renderQueue();
  }

  function validate(file) {
    if (!file.size) throw Error(file.name + " est vide.");
    if (file.size > 2_000_000_000) throw Error(file.name + " dépasse la limite de 2 Go.");
  }

  function validateAttachment(file) {
    validate(file);
    if (!linked && file.name.trim().length > 150)
      throw Error("Le nom d’une pièce jointe locale est limité à 150 caractères.");
    if (!linked && file.size > MiB) throw Error("Configurez B2 ou GitHub pour dépasser 1 Mio par fichier.");
  }

  async function upload(file, path, version, source, progress) {
    validate(file);
    if (file.size >= 10 * MiB) {
      // Ne jamais lire toute l’archive en mémoire sur le téléphone.
      const transfer = await request("storage/upload", "POST", { path, size: file.size, source: source || undefined });
      const base = "storage/upload?ticket=" + encodeURIComponent(transfer.ticket);
      const target = transfer.source === "github" ? "GitHub" : "Backblaze B2";
      const active = () => {
        if (version !== generation) throw Error("Session fermée.");
      };
      try {
        for (let offset = 0; offset < file.size; offset += transfer.chunk) {
          active();
          const end = Math.min(file.size, offset + transfer.chunk);
          progress.textContent = file.name + " · " + Math.floor(100 * offset / file.size) + " % reçus par le Worker";
          const ack = await request(base + "&offset=" + offset, "POST", file.slice(offset, end));
          if (ack.offset !== end) throw Error("Bloc non confirmé. Relancez l’envoi.");
        }
        active();
        progress.textContent = file.name + " · Enregistrement et vérification sur " + target + "…";
        for (;;) {
          const result = await request(base + "&finish=1&step=1", "POST", {});
          if (!result.pending) return result;
          active();
          progress.textContent = file.name + " · " + Math.floor(100 * result.verifiedBytes / file.size)
            + " % vérifiés sur " + target + "…";
        }
      } catch (error) {
        if (version === generation) await request(base + "&cancel=1", "POST", {}).catch(() => {});
        throw error;
      }
    }
    // Empreinte de contenu exigée par l’API native B2.
    const hash = await crypto.subtle.digest("SHA-1", await file.arrayBuffer());
    if (version !== generation) return;
    const sha = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
    return request("storage?path=" + encodeURIComponent(path) + (source ? "&source=" + source : ""), "POST", file, {
      "Content-Type": "application/octet-stream", "X-Content-Sha1": sha,
    });
  }

  $("attach").onclick = () => $("attachments").click();
  $("attachments").onchange = e => {
    const files = Array.from(e.target.files);
    e.target.value = "";
    try {
      if (files.length + queue.length > 5) throw Error("Cinq pièces jointes maximum par message.");
      files.forEach(validateAttachment);
      for (const file of files) queue.push({ file, name: file.name, size: file.size });
      status.textContent = linked ? "À l’envoi, les fichiers seront déposés dans pièces-jointes/." : "";
      renderQueue();
      draft.focus();
    } catch (error) {
      status.textContent = error.message;
    }
  };

  draft.oninput = () => {
    const match = /^#([1-9]\d*)[ \t]+/.exec(draft.value);
    if (!match) return enableSend();
    draft.setRangeText("", 0, match[0].length, "preserve");
    byNumber(match[1]);
  };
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
      const cmd = !quote && !queue.length && draft.value.trim().toLowerCase();
      const move = cmd && /^\/github(?:\s+@(cerveau|muse|twin))?$/.exec(cmd);
      if (move) {
        if (await githubAccess("request", { cerveau:"A", muse:"B", twin:"C" }[move[1]] || "A")) {
          draft.value = status.textContent = "";
          sent();
        }
        return;
      }
      if (!/^\/(muse|twin) (stop|start)$/.test(cmd) && !(await githubAccess("message"))) return;
      if (version !== generation) return;
      const body = new FormData();
      body.set("text", draft.value);
      if (quote) body.set("replyTo", quote.id);
      await prepareFiles(queue, body, status);
      if (version !== generation) return;
      status.textContent = "Envoi…";
      await request("messages", "POST", body);
      if (version !== generation) return;
      queue = [];
      reply(null);
      draft.value = status.textContent = "";
      sent();
    } catch (error) {
      if (version === generation) {
        status.textContent = error.message + (queue.some(p => p.path) ?
          " Les documents déjà déposés restent disponibles dans le dossier du projet." : "");
      }
    } finally {
      if (version === generation) {
        sending = false;
        renderQueue();
        if (!$("composer").hidden && !$("documents").open) draft.focus();
      }
    }
  };

  async function prepareFiles(parts, body, progress) {
    const version = generation;
    const storage = [];
    for (const part of parts) {
      if (part.file && linked) {
        progress.textContent = "Dépôt de " + part.name + "…";
        const path = "pièces-jointes/" + crypto.randomUUID() + "/" + part.name;
        const saved = await upload(part.file, path, version, part.source, progress);
        if (version !== generation) throw Error("Session fermée.");
        // Une nouvelle tentative après un échec réutilise le dépôt réussi.
        part.path = saved.path;
        part.source = saved.source;
        delete part.file;
      }
      if (part.path) storage.push({ path: part.path, size: part.size, source:part.source });
      else body.append("file", part.file);
    }
    body.set("storage", JSON.stringify(storage));
  }

  function attachRemote(file) {
    if (sending || queue.length >= 5 || queue.some(p => p.path === file.path && p.source === file.source)) {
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

  $("uploadDocs").onclick = () => $("documentsInput").click();
  $("documentsInput").onchange = async e => {
    const files = Array.from(e.target.files);
    e.target.value = "";
    if (!files.length || uploading) return;
    const version = generation;
    const target = $("uploadTargetLabel").hidden ? null : $("uploadTarget").value;
    const folder = $("subfolder").value.trim().replace(/\/+$/, "");
    const progress = $("uploadStatus");
    uploading = $("uploadDocs").disabled = $("subfolder").disabled = true;
    let done = 0;
    try {
      for (const file of files) {
        progress.textContent = "Dépôt " + (done + 1) + "/" + files.length + " · " + file.name + "…";
        await upload(file, (folder ? folder + "/" : "") + file.name, version, target, progress);
        if (version !== generation) return;
        done++;
      }
      progress.textContent = done === 1 ? "Document déposé." : done + " documents déposés.";
    } catch (error) {
      if (version === generation) progress.textContent = done + "/" + files.length + " · " + error.message;
    } finally {
      if (version === generation) {
        uploading = $("uploadDocs").disabled = $("subfolder").disabled = false;
        if (done) uploaded(folder, done === files.length);
      }
    }
  };
  return { update, reset, attachRemote, reply, prepareFiles, validateAttachment, destinationPicker };
}
