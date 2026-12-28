import { jobKinds } from "./formats.js";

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

export function initActivity({ $, node, icon, avatar, names, date, scoped, request, notify }) {
  const panel = $("generationPanel");
  const history = new Map();
  let active = [],
    totals = {},
    version = 0,
    before = null,
    previous = "",
    session,
    offset = 0,
    busy = false;

  function tick() {
    if (!session || document.hidden) return;
    $("brainTimer").textContent = elapsed(Date.now() + offset - session.started);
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
    if (job.detail) row.append(node("p", job.detail));
    const wrapper = node("div", null, "generationWrap");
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
      const file = node("a", "Fichier #" + job.file);
      file.append(icon("download"));
      file.href = scoped("files/" + job.file);
      file.download = "";
      wrapper.append(file);
    }
    return wrapper;
  }

  function render() {
    const list = $("generations");
    const expanded = new Set([...list.querySelectorAll(".generation[open]")].map((e) => e.dataset.id));
    const closed = new Set(
      [...list.querySelectorAll(".generationGroup:not([open])")].map((e) => e.dataset.state),
    );
    const jobs = [
      ...active,
      ...[...history.values()].sort((a, b) => b.updated - a.updated || b.id - a.id),
    ];
    const known = new Set(["queued", "running", "done"]);
    list.replaceChildren();
    for (const [state, label] of groups) {
      const rows = jobs.filter((j) => (state === "other" ? !known.has(j.state) : j.state === state));
      const count = totals[state] ?? rows.length;
      if (state === "other" && !count) continue;
      const group = node("details", null, "generationGroup");
      group.dataset.state = state;
      group.open = !closed.has(state);
      const head = node("summary", label);
      head.append(node("b", String(count)), icon("down"));
      group.append(head);
      for (const job of rows) group.append(generation(job, expanded));
      if (!rows.length)
        group.append(node("small", count ? "Voir les générations précédentes" : "Aucune génération"));
      list.append(group);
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
  $("generationDialog").onclose = () => $("generationSlot").append(panel);

  function update({ project, generationTotals, serverTime }) {
    session = project.alert ? null : project.session;
    offset = serverTime - Date.now();
    const clock = $("brainTimer");
    clock.hidden = !session;
    clock.title = session ? "Session de Cerveau depuis le " + date(session.started) : "";
    tick();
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
    before = session = null;
    previous = "";
    active = [];
    $("moreGenerations").disabled = busy = false;
    $("generations").replaceChildren();
    $("brainTimer").hidden = true;
    $("brainTimer").textContent = $("brainTimer").title = "";
  }
  return { update, reset };
}
