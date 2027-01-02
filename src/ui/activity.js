import { jobKinds, mediaFamily } from "./formats.js";

const groups = [
  ["queued", "Demandées"],
  ["running", "En cours"],
  ["done", "Terminées"],
  ["other", "Échecs et annulations"],
];

function elapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

export function initActivity({
  $,
  node,
  icon,
  avatar,
  names,
  date,
  scoped,
  request,
  notify,
  mediaCard,
  referenceGallery,
  pausePlayers,
  discardRow,
}) {
  const panel = $("generationPanel");
  const history = new Map();
  let active = [],
    totals = {},
    version = 0,
    before = null,
    previous = "",
    clockStart = null,
    offset = 0,
    busy = false;

  const clock = $("brainTimer");
  function tick() {
    if (clockStart == null || document.hidden) return;
    const ms = Date.now() + offset - clockStart;
    const duration = elapsed(ms);
    clock.textContent = duration;
    clock.dateTime = "PT" + Math.max(0, Math.floor(ms / 1000)) + "S";
    const label = clock.classList.contains("disconnected")
      ? "Cerveau déconnecté depuis "
      : "Session de Cerveau en cours depuis ";
    $("watchBanner").setAttribute("aria-label", label + duration + ". Suivre le travail des agents");
  }
  function updateClock(project, serverTime) {
    const offline = project?.disconnectedSince != null;
    clockStart = project?.disconnectedSince ?? project?.session?.started ?? null;
    clock.hidden = clockStart === null;
    clock.classList.toggle("disconnected", offline);
    if (clock.hidden) {
      clock.title = clock.textContent = "";
      clock.removeAttribute("datetime");
      $("watchBanner").setAttribute("aria-label", "Suivre le travail des agents");
      return;
    }
    offset = serverTime - Date.now();
    clock.title = (offline ? "Perte de contact depuis le " : "Session de Cerveau depuis le ") + date(clockStart);
    tick();
  }
  setInterval(tick, 1000);

  function generation(job, expanded) {
    const row = node("details", null, "generation");
    row.dataset.id = job.id;
    row.open = expanded.has(String(job.id));
    const head = node("summary", null);
    const title = node("span", null);
    const meta = [names[job.assignee], jobKinds[job.kind]];
    if (job.state === "failed") meta.push("Échec");
    if (job.state === "cancelled") meta.push("Annulée");
    const ref = node("strong", job.ref);
    ref.title = job.ref;
    title.append(ref, node("small", meta.join(" · ")));
    head.append(avatar(job.assignee), title);
    if (job.state === "running" && job.percent != null) head.append(node("b", job.percent + " %"));
    head.append(icon("down"));
    row.append(head, node("p", job.request), node("small", date(job.updated)));
    if (job.images?.length) row.append(referenceGallery(job.images));
    if (job.detail) row.append(node("p", job.detail));
    const wrapper = node("div", null, "generationWrap");
    wrapper.dataset.id = job.id;
    wrapper.append(row);
    if (job.state === "running") {
      if (job.stage) wrapper.append(node("div", job.stage, "stageText"));
      if (job.percent != null) {
        const meter = node("progress", null);
        meter.max = 100;
        meter.value = job.percent;
        meter.setAttribute("aria-label", "Progression de " + job.ref);
        wrapper.append(meter);
      }
    }
    if (job.file) {
      const file = node("a", "Télécharger");
      const label = job.ref + " · " + names[job.assignee];
      file.setAttribute("aria-label", "Télécharger " + label);
      file.prepend(icon("download"));
      file.append(node("span", "#" + job.file));
      file.href = scoped("files/" + job.file);
      file.download = "";
      // Le Worker vérifie la famille du média lors de la livraison.
      wrapper.append(mediaCard({ id: job.file, label }, file, mediaFamily(job.kind)));
    }
    return wrapper;
  }

  function render() {
    const list = $("generations");
    const expanded = new Set([...list.querySelectorAll(".generation[open]")].map((e) => e.dataset.id));
    const jobs = [
      ...active,
      ...[...history.values()].sort((a, b) => b.updated - a.updated || b.id - a.id),
    ];
    const known = new Set(["queued", "running", "done"]);
    for (const [state, label] of groups) {
      const rows = jobs.filter((j) => (state === "other" ? !known.has(j.state) : j.state === state));
      const count = totals[state] ?? rows.length;
      let group = list.querySelector(`.generationGroup[data-state="${state}"]`);
      if (state === "other" && !count) {
        group?.remove();
        continue;
      }
      if (!group) {
        group = node("details", null, "generationGroup");
        group.dataset.state = state;
        group.open = true;
        group.ontoggle = () => {
          if (!group.open) pausePlayers(group);
        };
        const head = node("summary", label);
        head.append(node("b", ""), icon("down"));
        group.append(head);
        list.append(group);
      }
      group.querySelector("summary b").textContent = count;
      group.querySelector(":scope > small")?.remove();
      // Les livraisons sont immuables. Garder leurs lecteurs dans le DOM
      // préserve la lecture lors d’une progression ou du chargement d’une page.
      const existing = new Map(
        [...group.querySelectorAll(".generationWrap")].map((el) => [el.dataset.id, el]),
      );
      const keep = new Set(state === "done" ? rows.map((job) => String(job.id)) : []);
      for (const [id, el] of existing) if (!keep.has(id)) discardRow(el);
      let cursor = group.firstElementChild.nextElementSibling;
      for (const job of rows) {
        const card = state === "done" && existing.get(String(job.id));
        if (card && card === cursor) cursor = cursor.nextElementSibling;
        else group.insertBefore(card || generation(job, expanded), cursor);
      }
      if (!rows.length)
        group.append(node("small", count ? "Voir les générations précédentes" : "Aucune génération"));
    }
    $("moreGenerations").hidden = !before;
    $("moreGenerations").textContent = "Générations précédentes";
    $("openGenerations").title = active.length + " demande(s) active(s)";
  }

  $("moreGenerations").onclick = async () => {
    if (!before || busy) return;
    const generation = version;
    const button = $("moreGenerations");
    button.disabled = busy = true;
    try {
      const data = await request("generations?before=" + before);
      if (generation !== version) return;
      for (const job of data.items) history.set(job.id, job);
      before = data.more ? data.items.at(-1).id : null;
      render();
    } catch (e) {
      if (generation === version) notify(e);
    } finally {
      if (generation === version) button.disabled = busy = false;
    }
  };

  $("openGenerations").onclick = () => {
    $("generationDialog").append(panel);
    $("generationDialog").showModal();
  };
  $("generationDialog").onclose = () => {
    pausePlayers(panel);
    $("generationSlot").append(panel);
  };
  matchMedia("(max-width: 820px)").addEventListener("change", (event) => {
    if (event.matches && !$("generationDialog").open) pausePlayers(panel);
  });

  function update({ project, generationTotals, serverTime }) {
    updateClock(project, serverTime);
    const next = project.jobs.filter((j) => ["running", "queued"].includes(j.state));
    // list() contient toutes les demandes actives et au moins les dix
    // dernières clôtures s’il en existe autant, dans le même ordre que history().
    const latest = project.jobs.filter((j) => !["running", "queued"].includes(j.state)).slice(0, 10);
    const key = JSON.stringify([next, latest, generationTotals]);
    if (previous === key) return;
    totals = generationTotals;
    if (!latest.some((j) => history.has(j.id))) {
      // Ne pas sauter une page après une longue déconnexion.
      version++;
      $("moreGenerations").disabled = busy = false;
      history.clear();
    }
    for (const job of latest) history.set(job.id, job);
    if (history.size >= totals.done + totals.other) before = null;
    else if (!before || !history.has(before)) before = latest.at(-1)?.id;
    previous = key;
    active = next;
    render();
  }

  function reset() {
    version++;
    history.clear();
    before = null;
    previous = "";
    active = [];
    $("moreGenerations").disabled = busy = false;
    for (const group of [...$("generations").children]) discardRow(group);
    updateClock(null);
  }
  return { update, reset };
}
