"use strict";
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
let timer, toast;

function disconnected() {
  ++epoch;
  clearTimeout(timer);
  $("secret").close();
  $("token").value = "";
  $("login").reset();
  $("dash").hidden = true;
  $("auth").hidden = false;
  $("error").textContent = "";
  $("list").replaceChildren();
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
    if (btn.dataset.tab === tab) $("title").textContent = btn.textContent;
  }
  $("history").hidden = tab === "key";
  $("access").hidden = tab !== "key";
  if (tab !== "key") render(true);
}

function entry(item) {
  const row = node("div", null, "item");
  const content = node("div", null, "content");
  content.append(node("strong", "IA " + item.agent), node("time", date(item.time) + " · #" + item.id));
  if (item.name) {
    const link = node("a", null);
    link.href = "/admin/files/" + item.id;
    link.download = item.name;
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS(icon.namespaceURI, "use");
    use.setAttribute("href", "#download");
    icon.append(use);
    link.append(node("span", item.name + " · " + Math.ceil(item.size / 1024) + " Kio"), icon);
    content.append(link);
  } else content.append(node("div", item.text, "message"));
  row.append(node("div", item.agent, "avatar " + item.agent), content);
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
  $("list").replaceChildren(...filtered.map(entry));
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

function cards() {
  $("cards").replaceChildren(
    ...agents.map(({ id, created }) => {
      const card = node("article", null);
      const head = node("div", null, "agent");
      head.append(node("div", id, "avatar " + id), node("strong", "IA " + id));
      const actions = node("div", null, "actions");
      const create = node("button", created ? "Renouveler" : "Créer le token", "primary");
      create.onclick = () => change(id, "POST", created);
      actions.append(create);
      if (created) {
        const revoke = node("button", "Révoquer", "danger");
        revoke.onclick = () => change(id, "DELETE", created);
        actions.append(revoke);
      }
      card.append(head, actions, node("p", created ? "Créé le " + date(created) : "Aucun token actif"));
      $("cards").append(card);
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
    else if ((dirty || result.items.length) && tab !== "key") {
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
sync();
