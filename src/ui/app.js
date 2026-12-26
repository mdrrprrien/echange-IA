import { agentPrompt } from "./prompt.js";
const $ = (id) => document.getElementById(id);
const node = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text !== null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
const date = (ms) => new Date(ms).toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "medium" });
let tab = "chat",
  items = [],
  agents = [],
  previous = false,
  epoch = 0,
  pending = false;
const drafts = new Map();
let timer,
  toast,
  inbox = null,
  filter = "pending",
  loadedRevision = -1,
  loadingQuestions = 0;
const icon = (name) => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#" + name);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
};
function avatar(id) {
  const el = node("span", id, "avatar " + id);
  el.setAttribute("aria-hidden", "true");
  return el;
}

// Deux faisceaux de courbes, un par interlocuteur. Il s’agit du signe du salon, sans données simulées.
for (const el of document.querySelectorAll(".signal")) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 360 152");
  for (let j = 0; j < 2; j++) {
    const g = document.createElementNS(ns, "g");
    if (j) g.setAttribute("transform", "rotate(180 180 76)");
    g.setAttribute("stroke", j ? "#819aff" : "#ff7041");
    for (let i = 0; i < 34; i++) {
      const path = document.createElementNS(ns, "ellipse");
      const a = i / 33;
      path.setAttribute("cx", 114 + a * 38);
      path.setAttribute("cy", 76);
      path.setAttribute("rx", 87 - 6 * a);
      path.setAttribute("ry", 24 + 13 * a);
      path.setAttribute("transform", "rotate(" + (-35 + a * 73) + " " + (114 + a * 38) + " 76)");
      g.append(path);
    }
    svg.append(g);
  }
  el.append(svg);
}

function disconnected() {
  ++epoch;
  clearTimeout(timer);
  $("promptDialog").close();
  $("secret").close();
  $("viewer").close();
  $("large").removeAttribute("src");
  $("questionList").replaceChildren();
  $("announcement").textContent = "";
  $("pendingText").textContent = "";
  $("agents").replaceChildren();
  inbox = null;
  filter = "pending";
  loadedRevision = -1;
  ++loadingQuestions;
  document.title = "Échange IA";
  $("token").value = "";
  $("login").reset();
  $("dash").hidden = true;
  $("auth").hidden = false;
  $("error").textContent = "";
  $("list").replaceChildren();
  tab = "chat";
  drafts.clear();
  $("notice").hidden = true;
  $("cards").replaceChildren();
  $("search").value = $("who").value = "";
  items = [];
  agents = [];
  pending = previous = false;
}

async function request(path, method = "GET", data) {
  const res = await fetch("/admin/" + path, {
    method,
    headers: { "X-Salon": "dashboard", "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const result = await res.json();
  if (res.status === 401 && path !== "login") {
    disconnected();
    throw new Error("Connexion requise");
  }
  if (!res.ok) throw new Error(result.error || "Erreur de connexion");
  return result;
}

function notify(error) {
  clearTimeout(toast);
  $("notice").textContent = error.message;
  $("notice").hidden = false;
  toast = setTimeout(() => ($("notice").hidden = true), 5000);
}

function show(name) {
  tab = name;
  for (const btn of document.querySelectorAll("[data-tab]")) {
    btn.setAttribute("aria-current", String(btn.dataset.tab === tab));
    if (btn.dataset.tab === tab) $("title").textContent = btn.querySelector("span").textContent;
  }
  $("history").hidden = tab === "key" || tab === "ask";
  $("questions").hidden = tab !== "ask";
  if (tab === "ask" && loadedRevision !== inbox.revision) loadQuestions();
  $("access").hidden = tab !== "key";
  if (!$("history").hidden) render(true);
}

function entry(item) {
  const row = node("div", null, "item");
  const content = node("div", null, "content");
  const meta = node("div", null, "meta");
  const time = new Date(item.time).toLocaleTimeString("fr-FR");
  meta.append(
    node("strong", "IA " + item.agent),
    node("time", time),
    node("span", "#" + item.id, "number"),
  );
  content.append(meta);
  if (item.name) {
    const link = node("a", null);
    link.href = "/admin/files/" + item.id;
    link.download = item.name;
    link.append(
      icon("paper"),
      node("span", item.name),
      node("small", Math.ceil(item.size / 1024) + " Kio"),
      icon("download"),
    );
    content.append(link);
  } else content.append(node("div", item.text, "message"));
  row.append(avatar(item.agent), content);
  return row;
}

function end() {
  $("scroll").scrollTop = $("scroll").scrollHeight;
}
function render(bottom = false) {
  const q = $("search").value.trim().toLowerCase();
  const who = $("who").value;
  const filtered = items.filter(
    (i) =>
      (tab !== "folder" || i.name) &&
      (!who || who === i.agent) &&
      (i.name || i.text).toLowerCase().includes(q),
  );
  const frag = document.createDocumentFragment();
  let day = "";
  for (const item of filtered) {
    const stamp = new Date(item.time).toLocaleDateString("fr-FR", {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    if (day !== stamp) {
      day = stamp;
      frag.append(node("div", stamp[0].toUpperCase() + stamp.slice(1), "day"));
    }
    frag.append(entry(item));
  }
  $("list").replaceChildren(frag);
  $("result").textContent =
    filtered.length + (tab === "folder" ? " fichier" : " échange") + (filtered.length > 1 ? "s" : "");
  $("older").hidden = !previous;
  $("empty").hidden = !!filtered.length;
  const setup = !items.length && agents.some((a) => !a.created);
  $("emptyIcon").setAttribute("href", "#" + tab);
  $("configure").hidden = !setup;
  $("emptyTitle").textContent =
    q || who ? "Aucun résultat" : tab === "folder" ? "Aucun fichier" : "En attente du premier échange";
  $("hint").textContent = setup
    ? "Créez un token pour chaque IA, puis connectez les deux agents au salon."
    : previous
      ? "Chargez les échanges précédents pour remonter plus loin."
      : q || who
        ? "Essayez un autre filtre."
        : "Les nouveaux envois apparaîtront automatiquement ici.";
  if (bottom) end();
}

function previewPrompt(id) {
  $("promptTitle").textContent = "Prompt de l’IA " + id;
  $("copyFeedback").textContent = "";
  $("promptText").value = agentPrompt(id, location.origin);
  $("copyPrompt").onclick = () => copyInstructions(id);
  $("promptDialog").showModal();
  $("promptText").scrollTop = 0;
}

async function copyInstructions(id) {
  const version = epoch;
  const dialog = $("promptDialog");
  const inDialog = dialog.open;
  try {
    await navigator.clipboard.writeText(agentPrompt(id, location.origin));
    if (version !== epoch) return;
    const message = "Prompt de l’IA " + id + " copié.";
    if (inDialog) $("copyFeedback").textContent = message;
    else notify({ message });
  } catch {
    if (version !== epoch || (inDialog && !dialog.open)) return;
    if (!dialog.open) previewPrompt(id);
    $("promptText").focus();
    $("promptText").select();
    $("copyFeedback").textContent = "Texte sélectionné. Utilisez Copier ou Ctrl/Cmd + C.";
  }
}

for (const id of ["A", "B"]) {
  const group = node("div", null, "promptGroup");
  const copy = node("button", null, "copyAgent");
  copy.append(avatar(id), node("span", "Copier le prompt IA " + id), icon("duplicate"));
  copy.onclick = () => copyInstructions(id);
  const preview = node("button", null, "showPrompt");
  preview.title = "Voir le prompt de l’IA " + id;
  preview.setAttribute("aria-label", preview.title);
  preview.append(icon("eye"));
  preview.onclick = () => previewPrompt(id);
  group.append(copy, preview);
  $("prompts").append(group);
}
$("closePrompt").onclick = () => $("promptDialog").close();
$("promptDialog").onclose = () => {
  $("promptText").value = "";
  $("copyFeedback").textContent = "";
};

function cards() {
  $("agents").replaceChildren(
    ...agents.map(({ id, created }) => {
      const row = node("div", null, "identity");
      row.append(
        avatar(id),
        node("strong", "IA " + id),
        node("span", created ? "Token actif" : "Sans token"),
      );
      return row;
    }),
  );
  $("cards").replaceChildren(
    ...agents.map(({ id, created }) => {
      const card = node("article", null);
      const head = node("div", null, "agent");

      const actions = node("div", null, "actions");
      const create = node("button", created ? "Renouveler" : "Créer le token", "primary");
      create.onclick = () => change(id, "POST", created);
      actions.append(create);
      if (created) {
        const revoke = node("button", "Révoquer", "danger");
        revoke.onclick = () => change(id, "DELETE", created);
        actions.append(revoke);
      }
      const detail = node("div", null);
      detail.append(
        node("strong", "IA " + id),
        node("p", created ? "Créé le " + date(created) : "Aucun token actif"),
      );
      head.replaceChildren(avatar(id), detail);
      card.append(head, actions);

      return card;
    }),
  );
}

async function change(id, method, created) {
  if (
    created &&
    !confirm("Le token actuel de l’IA " + id + " cessera immédiatement de fonctionner. Continuer ?")
  )
    return;
  const version = epoch;
  document.querySelectorAll("#cards button").forEach((b) => (b.disabled = true));
  try {
    const { token } = await request("tokens/" + id, method);
    if (version !== epoch) return;
    if (token) {
      $("tokenTitle").textContent = "Token de l’IA " + id;
      $("token").value = token;
      $("copy").textContent = "Copier le token";
      $("secret").showModal();
    }
    agents.find((a) => a.id === id).created = token ? Date.now() : null;
  } catch (e) {
    notify(e);
  } finally {
    cards();
  }
}

function status(online) {
  $("live").textContent = online ? "En direct" : "Reconnexion…";
  $("live").classList.toggle("ok", online);
}

async function sync() {
  if (pending) return;
  clearTimeout(timer);
  pending = true;
  const version = epoch;
  let delay = 4000;
  try {
    const first = $("dash").hidden;
    const result = await request("events" + (items.length ? "?after=" + items.at(-1).id : ""));
    if (version !== epoch) return;
    updateSummary(result.inbox);
    const dirty = JSON.stringify(result.agents) !== JSON.stringify(agents);
    agents = result.agents;
    if (dirty || first) cards();
    if (!items.length) previous = result.more;
    else if (result.more) delay = 100;
    items.push(...result.items);
    $("auth").hidden = true;
    $("dash").hidden = false;
    status(true);
    if (first) show("chat");
    else if ((dirty || result.items.length) && !$("history").hidden) {
      const box = $("scroll");
      render(box.scrollHeight - box.clientHeight - box.scrollTop < 65);
    }
  } catch (e) {
    if (version !== epoch) return;
    if ($("dash").hidden) {
      disconnected();
      $("error").textContent = e.message;
    } else status(false);
  } finally {
    if (version === epoch) {
      pending = false;
      if (!document.hidden) timer = setTimeout(sync, delay);
    }
  }
}

$("login").onsubmit = async (e) => {
  e.preventDefault();
  const button = $("login").querySelector("button");
  button.disabled = true;
  try {
    await request("login", "POST", Object.fromEntries(new FormData($("login"))));
    $("login").reset();
    await sync();
  } catch (e) {
    $("error").textContent = e.message;
  } finally {
    button.disabled = false;
  }
};
$("logout").onclick = async () => {
  try {
    await request("logout", "POST");
    disconnected();
  } catch (e) {
    notify(e);
  }
};
$("older").onclick = async () => {
  const version = epoch;
  $("older").disabled = true;
  try {
    const result = await request("events?before=" + items[0].id);
    if (version !== epoch) return;
    const box = $("scroll");
    const offset = box.scrollHeight - box.scrollTop;
    items.unshift(...result.items);
    previous = result.more;
    render();
    box.scrollTop = box.scrollHeight - offset;
  } catch (e) {
    notify(e);
  } finally {
    $("older").disabled = false;
  }
};
$("address").textContent = location.origin;
$("copyUrl").onclick = async () => {
  try {
    await navigator.clipboard.writeText(location.origin);
    $("copyUrl").textContent = "URL copiée";
  } catch {
    notify(new Error("Sélectionnez l’URL pour la copier."));
  }
};
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("token").value);
    $("copy").textContent = "Copié !";
  } catch {
    $("token").select();
    $("copy").textContent = "Utilisez Ctrl/Cmd + C";
  }
};
$("close").onclick = () => $("secret").close();
$("secret").onclose = () => ($("token").value = "");
$("bottom").onclick = end;
$("configure").onclick = () => show("key");
$("search").oninput = $("who").onchange = () => render();
document.querySelectorAll("[data-tab]").forEach((b) => (b.onclick = () => show(b.dataset.tab)));
document.addEventListener("visibilitychange", () => {
  clearTimeout(timer);
  if (!document.hidden && !$("dash").hidden) sync();
});
function updateSummary(data) {
  if (inbox && inbox.revision > data.revision) return;
  const prev = inbox;
  inbox = data;
  if (!$("mode").disabled) $("mode").value = data.mode;
  $("presence").dataset.mode = data.mode;
  $("modeNote").textContent = data.available
    ? "Les deux IA peuvent vous poser des questions. Changez votre statut en haut de page pour les suspendre."
    : "Les nouvelles questions sont bloquées. Les IA peuvent toujours échanger des messages et des fichiers.";
  $("count").textContent = data.pending;
  $("presence").title = data.available
    ? "Les IA peuvent vous poser des questions."
    : "Les demandes sont suspendues.";

  $("mobileNote").hidden = data.available;
  $("count").hidden = !data.pending;
  document.title = (data.pending ? "(" + data.pending + ") " : "") + "Échange IA";
  $("pendingText").textContent = data.next
    ? "IA " + data.next.agent + " · " + data.next.text
    : "Aucune question à traiter.";
  $("openInbox").textContent = data.pending ? "Répondre" : "Voir les questions";
  $("openInbox").append(icon("arrow"));
  if (prev && data.pending > prev.pending && data.available && tab !== "ask") {
    const badge = $("count");
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
      badge.animate(
        [{ transform: "scale(1)" }, { transform: "scale(1.3)" }, { transform: "scale(1)" }],
        { duration: 420 },
      );
    $("announcement").textContent = data.pending + " question(s) en attente";
  }
  if (tab === "ask" && (loadedRevision === -1 || !prev || prev.revision !== data.revision))
    loadQuestions();
}

$("mode").onchange = async () => {
  const mode = $("mode").value;
  $("mode").disabled = true;
  const version = epoch;
  try {
    const data = await request("status", "POST", { mode });
    if (version === epoch) updateSummary(data);
  } catch (e) {
    notify(e);
  } finally {
    $("mode").disabled = false;
    if (inbox) $("mode").value = inbox.mode;
  }
};

function questionRow(q) {
  if (q.answer) drafts.delete(q.id);
  const draft = drafts.get(q.id);
  const article = node("article", null, "question");
  article.dataset.id = q.id;
  const meta = node("div", null, "meta");
  meta.append(
    avatar(q.agent),
    node("strong", "IA " + q.agent),
    node("time", date(q.time)),
    node("span", "#" + q.id, "number"),
  );
  const text = node("h2", q.text);
  text.id = "heading-" + q.id;
  article.append(meta, text);
  const form = node("form", null);
  form.setAttribute("aria-labelledby", text.id);
  if (q.options.length) {
    const group = node("div", null, "options " + q.kind);
    q.options.forEach((opt, i) => {
      const option = node("div", null, "option");
      const label = node("label", null);
      const radio = node("input", null);
      radio.type = "radio";
      radio.name = "selected";
      radio.value = i + 1;
      radio.required = true;
      radio.disabled = !!q.answer;
      radio.checked = (q.answer?.selected ?? draft?.selected) === i + 1;
      const caption = node("span", null, "caption");
      caption.append(radio, node("span", opt.label));
      if (opt.fileId) caption.lastChild.append(node("small", " #" + opt.fileId));
      if (opt.fileId) {
        const src = "/admin/images/" + opt.fileId;
        const img = node("img", null);
        img.alt = "Proposition " + (i + 1);
        img.loading = "lazy";
        img.onerror = () => {
          img.alt = "Aperçu indisponible";
        };
        img.src = src;
        label.append(img);
        const zoom = node("button", null, "zoom");
        zoom.type = "button";
        zoom.setAttribute("aria-label", "Agrandir " + opt.label);
        zoom.append(icon("expand"));
        zoom.onclick = () => {
          $("imageTitle").textContent = opt.label;
          $("large").alt = opt.label;
          $("large").src = src;
          $("viewer").showModal();
        };
        option.append(zoom);
      }
      label.append(caption);
      option.append(label);
      group.append(option);
    });
    form.append(group);
  }
  if (q.answer) {
    const answer = node("div", null, "reply");
    answer.append(node("strong", "Votre réponse"), node("time", date(q.answered)));
    if (q.answer.label) answer.append(node("p", q.answer.label));
    if (q.answer.text) answer.append(node("p", q.answer.text));
    form.append(answer);
  } else {
    const field = node("textarea", null);
    field.maxLength = 4000;
    field.rows = 3;
    field.name = "text";
    field.value = draft?.text ?? "";
    form.oninput = () =>
      drafts.set(q.id, { text: field.value, selected: Number(new FormData(form).get("selected")) });
    field.required = q.kind === "text";
    field.placeholder = field.required ? "Votre réponse…" : "Commentaire facultatif…";
    field.setAttribute("aria-label", field.placeholder);
    const submit = node("button", "Envoyer à IA " + q.agent, "primary");
    submit.append(icon("arrow"));
    form.append(field, submit);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const version = epoch;
      submit.disabled = true;
      try {
        const data = { text: field.value.trim() };
        if (q.options.length) data.selected = Number(new FormData(form).get("selected"));
        await request("questions/" + q.id + "/answer", "POST", data);
        if (version !== epoch) return;
        notify(new Error("Réponse envoyée à IA " + q.agent + "."));
        loadedRevision = -1;
        drafts.delete(q.id);
        article.remove();
        await loadQuestions();
        await sync();
      } catch (e) {
        notify(e);
      } finally {
        submit.disabled = false;
      }
    };
  }
  article.append(form);
  return article;
}

async function loadQuestions(more = false) {
  const serial = ++loadingQuestions;
  const revision = inbox.revision;
  const list = $("questionList");
  const last = list.lastElementChild?.dataset.id;
  const state = filter;
  for (const button of document.querySelectorAll("[data-state]"))
    button.setAttribute("aria-pressed", String(button.dataset.state === filter));
  $("moreQuestions").disabled = true;
  try {
    const data = await request("questions?state=" + state + (more && last ? "&before=" + last : ""));
    if (serial !== loadingQuestions) return;
    const existing = new Map([...list.querySelectorAll("article")].map((el) => [+el.dataset.id, el]));
    if (state === "pending") {
      for (const id of drafts.keys()) if (!data.items.some((q) => q.id === id)) drafts.delete(id);
    }
    if (!more) {
      for (const row of existing.values())
        if (!data.items.some((q) => q.id === +row.dataset.id)) row.remove();
      list.querySelector(".blank")?.remove();
    }
    // Ne jamais remplacer une réponse en cours de rédaction lors de la synchronisation.
    let anchor = more ? null : list.firstElementChild;
    for (const q of data.items) {
      const row = existing.get(q.id) || questionRow(q);
      if (row !== anchor) list.insertBefore(row, anchor);
      anchor = row.nextElementSibling;
    }
    if (!list.children.length) {
      const blank = node("div", null, "blank");
      blank.append(
        icon("inbox"),
        node("h2", state === "pending" ? "Tout est à jour" : "Aucune réponse envoyée"),
        node(
          "p",
          state === "pending"
            ? "Les demandes des IA apparaîtront ici."
            : "Vous retrouverez ici vos décisions et vos commentaires.",
        ),
      );
      list.append(blank);
    }
    $("moreQuestions").hidden = !data.more;
    loadedRevision = revision;
  } catch (e) {
    notify(e);
    loadedRevision = -1;
  } finally {
    if (serial === loadingQuestions) $("moreQuestions").disabled = false;
  }
}

for (const b of document.querySelectorAll("[data-state]"))
  b.onclick = () => {
    if (filter === b.dataset.state) return;
    filter = b.dataset.state;
    $("questionList").replaceChildren();
    $("questionScroll").scrollTop = 0;
    loadQuestions();
  };
$("moreQuestions").onclick = () => loadQuestions(true);
$("openInbox").onclick = () => {
  if (filter !== "pending") $("questionList").replaceChildren();
  filter = "pending";
  loadedRevision = -1;
  $("questionScroll").scrollTop = 0;
  show("ask");
};
$("dismiss").onclick = () => $("viewer").close();
$("viewer").onclose = () => $("large").removeAttribute("src");
sync();
