import { previewType, jobKinds } from "./formats.js";
import { fileLinks, mentionsIn } from "./mentions.js";
import { initImport } from "./import.js";
import { initThread } from "./thread.js";
import { initComposer, attachMentions } from "./compose.js";
import { initExplorer } from "./explorer.js";
import { initActivity } from "./activity.js";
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
  reads = [],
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
  if (id === "admin") el.replaceChildren(icon("user"));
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

const names = { A: "Cerveau", B: "Muse", C: "Twin", admin: "Vous" };
const labels = {
  plan: "Plan de projet",
  step: "Étape guidée",
  review: "Validation finale",
  auto: "Autonomie complète",
};
const states = {
  ready: "Prêt à démarrer",
  running: "En cours",
  review: "Validation requise",
  done: "Terminé",
  paused: "En pause",
};
const selected = Number(new URLSearchParams(location.search).get("project"));
const projectId = Number.isSafeInteger(selected) && selected > 0 ? selected : 1;
let project = null,
  projectKey = "",
  noteUrl;
function scoped(path) {
  const url = new URL("/admin/" + path, location.origin);
  if (!["login", "logout"].includes(path)) url.searchParams.set("project", projectId);
  return url;
}
function go(id, access = false) {
  location.assign("/?project=" + id + (access ? "#key" : ""));
}
$("projects").onchange = () => go($("projects").value);
for (const button of document.querySelectorAll("[data-close]"))
  button.onclick = () => $(button.dataset.close).close();
function updateProjects(result) {
  const list = result.projects;
  project = result.project;
  if (result.github && (!gitDefaults || result.github.revision >= gitDefaults.revision))
    gitDefaults = result.github;
  showGitDefault();
  composer.update(project, tab);
  explorer.update(project, tab);
  const key = JSON.stringify(list);
  if (key !== projectKey) {
    projectKey = key;
    $("projects").replaceChildren(
      ...list.map(
        (p) =>
          new Option(
            p.title +
              (p.alert
                ? " · Relance"
                : p.state === "review"
                  ? " · À valider"
                  : p.pending
                    ? " · " + p.pending + " question(s)"
                    : ""),
            p.id,
            false,
            p.id === project.id,
          ),
      ),
    );
  }
  $("clientRoot").textContent = project.folder + "/";
  $("stationTitle").textContent = project.title;
  $("modeTitle").textContent = project.objective ? labels[project.mode] : "Projet à définir";
  $("progress").textContent = project.objective
    ? states[project.state] +
      (project.last ? " · Dernière activité de Cerveau le " + date(project.last) : "")
    : "Décrivez votre objectif avant de démarrer.";
  if (project.move) {
    const m = project.move;
    $("progress").textContent += " · GitHub " +
      (m.paused ? "en pause" : !m.background ? "à reprendre" : m.retryAt ? "en attente" : "en cours") +
      (m.percent == null ? "" : " · " + m.percent + " %");
  }
  const warning =
    list.find((p) => p.id === project.id && (p.alert || p.state === "review")) ||
    list.find((p) => p.alert || p.state === "review");
  $("alertLine").hidden = !warning && !!project.objective;
  $("alertAction").textContent = warning
    ? (warning.id !== project.id ? warning.title + " · " : "") +
      (warning.alert
        ? warning.reminded
          ? "Rappel de l’équipe · Vérifiez la session de Cerveau et relancez-le si nécessaire."
          : "Cerveau est silencieux depuis plus de 10 min. Relancez-le avec son prompt habituel."
        : "Cerveau attend votre validation avant la version finale.")
    : "Définir l’objectif et le mode de cette conversation →";
  $("alertAction").onclick = () =>
    warning ? (warning.id !== project.id ? go(warning.id) : openInfo()) : edit(true);
  const banner = $("watchBanner");
  banner.hidden = !project.objective;
  banner.dataset.late = String(project.watchLate && !project.watchStopped);
  const brain = project.disconnectedSince != null ? "Déconnecté" : brainSummary(project);
  $("brainSummary").textContent = brain;
  $("brainSummary").title = brain;
  banner.classList.toggle("withTwin", project.twinEnabled);
  $("twinLane").hidden = !project.twinEnabled;
  $("twinLane").classList.toggle("late", project.twinLate && !project.twinStopped);
  for (const [role, stopped, late, last, summary] of [
    ["B", project.watchStopped, project.watchLate, project.muse, "museSummary"],
    ["C", project.twinStopped, project.twinLate, project.twin, "twinSummary"],
  ]) {
    const active = project.jobs.filter(
      (j) => j.assignee === role && ["queued", "running"].includes(j.state),
    );
    const current = active.find((j) => j.state === "running");
    const status = stopped
      ? "Veille arrêtée"
      : late
        ? "Contact perdu"
        : current
          ? current.ref + (current.percent != null ? " · " + current.percent + " %" : " · En production")
          : active.length
            ? active.length + " en attente"
            : last
              ? "En veille"
              : "À connecter";
    $(summary).textContent = status;
    $(summary).title = status;
  }
  if ($("projectSheet").open) showInfo();
}
const form = $("brief"),
  fields = form.elements;
let b2Revision = 0;
const reuseBucket = $("reuseBucket");
const storageChoice = $("storageChoice");
const gitDialog = $("githubDialog");
const gitRepo = $("githubRepository");
const gitToken = $("githubToken");
let gitDefaults = null,
  gitSettings = null,
  gitView = 0,
  formRepo = null;

function sshTester(button, report) {
  let target = null, lastScope;
  button.onclick = async () => {
    const current = target;
    if (!current || button.disabled) return;
    if (button.closest("#githubForm") && ($("githubKey").value.trim() || $("removeKey").checked)) {
      report.textContent = "Enregistrez vos changements avant de tester la clé.";
      return;
    }
    button.disabled = true;
    report.textContent = "Connexion SSH à GitHub…";
    try {
      const result = await request("github/ssh-test", "POST", current);
      if (target !== current) return;
      const reasons = {
        auth: "Clé SSH refusée ou illisible. Vérifiez la clé publique sur GitHub et le format de la clé privée.",
        denied: "GitHub refuse le push. Vérifiez le dépôt et l’option Allow write access de cette clé.",
        protocol: "Écriture non confirmée. GitHub n’a pas validé la simulation du push.",
        host: "Identité du serveur SSH non reconnue. Connexion interrompue.",
        timeout: "Délai dépassé. Droits non vérifiés, réessayez.",
        network: "Connexion SSH impossible. Droits non vérifiés, réessayez.",
      };
      const labels = { ready: "clé accessible", locked: "accès à autoriser", stopped: "veille arrêtée", token: "sans token" };
      report.replaceChildren(node("strong", result.write ? "SSH accepté · Écriture autorisée" :
        result.ssh ? (result.write === false ? "SSH accepté · Écriture refusée" : "SSH accepté · Écriture non confirmée") :
        result.ssh === false ? "Connexion SSH refusée" : "Test SSH non concluant",
        result.write ? "sshOK" : "danger"));
      report.append(node("span", result.write
        ? "Simulation de push acceptée sur " + current.repo + ". Les règles de branche restent applicables."
        : reasons[result.reason]));
      if (result.sameRepo) {
        const scope = !["github","both"].includes(project.storage) || project.move;
        report.append(node("span", scope ? "Accès des IA disponible après le déplacement et l’autorisation du projet." :
          result.access.map(a => names[a.role] + " · " + labels[a.status]).join("\n")));
      } else report.append(node("span", "Ce dépôt ne correspond pas au projet ouvert."));
    } catch (error) {
      if (target === current) report.textContent = error.message;
    } finally {
      if (target === current) button.disabled = false;
    }
  };
  return (repo, revision, reset = false, scope = "") => {
    if (!reset && target?.repo === repo && target?.revision === revision && lastScope === scope) return;
    lastScope = scope;
    target = revision ? { repo, revision } : null;
    report.replaceChildren();
    button.disabled = false;
    button.hidden = !target;
  };
}
const projectTest = sshTester($("sshTest"), $("projectReport"));

// Le navigateur ne reçoit que la partie publique des paires générées.
function pairPanel(id, settings) {
  const panel = $(id);
  panel.append($("sshPairTemplate").content.cloneNode(true));
  const find = cls => panel.querySelector("." + cls);
  const generate = find("generatePair"), output = find("publicValue"), feedback = find("keyInfo");
  const test = sshTester(find("testSSH"), find("sshReport"));
  function info(message, error = false) {
    feedback.textContent = message;
    feedback.classList.toggle("danger", error);
  }
  find("copyPublic").onclick = async () => {
    try {
      await navigator.clipboard.writeText(output.value);
      info("Clé publique copiée.");
    } catch {
      output.focus();
      output.select();
      info("La clé est sélectionnée. Utilisez la commande Copier.", true);
    }
  };
  function render(repo, config, revision) {
    const name = repo?.toLowerCase();
    const known = config?.repositories.some(r => r.toLowerCase() === name);
    const pub = revision && revision === config?.sshRevisions?.[name] && config.sshPublicKeys?.[name];
    test(repo, revision, true);
    output.value = pub || "";
    find("publicPart").hidden = !pub;
    const link = panel.querySelector("a");
    if (pub) link.href = "https://github.com/" + repo + "/settings/keys/new";
    else link.removeAttribute("href");
    generate.hidden = !settings && !!revision;
    generate.textContent = revision ? "Remplacer par une nouvelle paire" :
      settings && !known && repo ? "Enregistrer le dépôt et générer la paire" : "Générer une paire SSH";
    find("autoSave").textContent = revision
      ? (pub ? "Clé privée chiffrée et enregistrée sur le Worker." : "Une clé privée a déjà été importée.")
      : "La clé privée sera chiffrée et enregistrée immédiatement sur le Worker.";
    info("");
  }
  generate.onclick = async () => {
    const view = settings ? gitView : sshPending;
    const repo = settings ? gitRepo.value.trim() : view.data.repo;
    const config = settings ? gitSettings : gitDefaults;
    const name = repo.toLowerCase();
    const known = config.repositories.some(r => r.toLowerCase() === name);
    const revision = settings ? config.sshRevisions?.[name] ?? null : view.data.revision;
    if (settings && !$("githubForm").reportValidity()) return;
    if ((settings ? $("githubKey") : $("sshPrivate")).value.trim() || (settings && $("removeKey").checked))
      return info("Effacez la clé saisie ou décochez son retrait avant de générer une paire.", true);
    if (revision && !confirm("Remplacer la clé de " + repo + " pour tous ses projets ? Les accès et demandes en attente seront retirés. Supprimez aussi l’ancienne clé publique sur GitHub.")) return;
    const active = () => settings ? gitView === view && gitDialog.open : sshPending === view && sshDialog.open;
    if (settings) busyGit(true);
    else $("sshSubmit").disabled = $("sshPrivate").disabled = generate.disabled = true;
    info("Génération de la paire SSH…");
    try {
      const result = await request("github", "POST", {
        action: "generate", repo, revision: config.revision, deployRevision: revision,
        replace: !!revision, token: settings && !known ? gitToken.value.trim() : undefined,
      });
      if (!active()) return;
      gitDefaults = result;
      const next = result.sshRevisions[name];
      if (settings) {
        gitSettings = result;
        if (!known) {
          gitToken.value = "";
          $("githubRepos").append(new Option(repo, repo));
        }
        tokenHint();
      } else {
        view.data.revision = next;
        showSSHKey(repo, next);
        $("sshError").textContent = "";
      }
      if (!known) {
        project.githubDefault = result.repo;
        if (!["github","both"].includes(project.storage) && !project.move && !project.githubRequest)
          project.githubRepo = result.repo;
        showGitDefault();
      }
      if (project.githubRepo?.toLowerCase() === name) {
        project.deployRevision = next;
        project.deployAuthorized = false;
        delete project.githubRequest;
      }
      info("Paire enregistrée. Ajoutez la clé publique sur GitHub.");
      find("publicPart").scrollIntoView({ block: "nearest" });
      sync();
    } catch (error) {
      if (active()) info(error.message, true);
    } finally {
      if (active()) {
        if (settings) busyGit(false);
        else $("sshSubmit").disabled = $("sshPrivate").disabled = generate.disabled = false;
      }
    }
  };
  return { render, generate };
}
const gitPair = pairPanel("gitPair", true);
const projectPair = pairPanel("projectPair", false);
function showSSHKey(repo, revision) {
  $("sshNew").hidden = !!revision;
  $("sshPrivate").required = !revision;
  projectPair.render(repo, gitDefaults, revision);
}

function showGitDefault() {
  $("githubSummary").textContent = project.githubDefault
    ? "Dépôt par défaut · " + project.githubDefault
    : "Aucun dépôt configuré";
}
function feedbackGit(text, error = false) {
  $("githubFeedback").classList.toggle("danger", error);
  $("githubFeedback").textContent = text;
}
function busyGit(busy) {
  gitPair.generate.disabled = busy;
  $("githubKey").disabled = $("removeKey").disabled = gitRepo.disabled = gitToken.disabled = $("githubCheck").disabled = $("githubSave").disabled = busy;
}
function tokenHint() {
  const name = gitRepo.value.trim().toLowerCase();
  const saved = gitSettings?.repositories.some((repo) => repo.toLowerCase() === name);
  const ssh = gitSettings?.sshRevisions?.[name];
  gitPair.render(gitRepo.value.trim(), gitSettings, ssh);
  $("removeKeyRow").hidden = !ssh;
  $("githubKeyHint").textContent = ssh
    ? "Clé enregistrée. Laissez vide pour la conserver ou collez une nouvelle clé."
    : "Facultative pour le Worker. Nécessaire pour écrire aux IA depuis un projet GitHub.";
  gitToken.required = !saved;
  gitToken.placeholder = saved ? "Jeton déjà configuré" : "Coller le jeton privé";
  $("githubTokenHint").textContent = saved
    ? "Laissez ce champ vide pour conserver le jeton de ce dépôt ou collez son remplaçant."
    : "Utilisez un jeton limité à ce dépôt avec Contents en lecture et écriture.";
  feedbackGit("");
}
gitRepo.oninput = () => {
  $("githubKey").value = "";
  $("removeKey").checked = false;
  tokenHint();
};
gitToken.oninput = () => feedbackGit("");
function resetGit() {
  ++gitView;
  gitSettings = null;
  busyGit(false);
  gitRepo.value = gitToken.value = $("githubKey").value = "";
  $("removeKey").checked = $("sshConfig").open = false;
  $("githubRepos").replaceChildren();
  feedbackGit("");
}
gitDialog.onclose = () => {
  if (!gitDialog.open) resetGit();
};
for (const button of document.querySelectorAll("[data-github]")) {
  button.onclick = () => {
    resetGit();
    // Ouvrir pendant le geste tactile. Les synchronisations du fil ne doivent
    // jamais remplacer une valeur en cours de saisie.
    const repo = button.id === "githubProject" ? project.githubRepo : project.githubDefault || null;
    gitSettings = gitDefaults ?? { repo, repositories: repo ? [repo] : [] };
    $("githubRepos").replaceChildren(...gitSettings.repositories.map((name) => new Option(name, name)));
    gitRepo.value = repo || gitSettings.repo || "";
    tokenHint();
    gitDialog.showModal();
    gitRepo.focus();
  };
}
async function configureGit(action) {
  if (!gitSettings || $("githubSave").disabled || !$("githubForm").reportValidity()) return;
  const view = gitView;
  busyGit(true);
  feedbackGit("Vérification du dépôt privé…");
  try {
    // Compatibilité avec un tableau de bord chargé avant la mise à jour du Worker.
    if (action === "save" && gitSettings.revision == null) {
      const current = await request("github");
      if (view !== gitView || !gitDialog.open) return;
      gitSettings = current;
    }
    const result = await request("github", "POST", {
      action,
      repo: gitRepo.value.trim(),
      token: gitToken.value.trim(),
      deployKey: $("githubKey").value.trim(),
      removeDeploy: $("removeKey").checked,
      deployRevision: gitSettings.sshRevisions?.[gitRepo.value.trim().toLowerCase()] ?? null,
      revision: gitSettings.revision,
    });
    if (view !== gitView || !gitDialog.open) return;
    if (action === "test") {
      feedbackGit("Jeton du Worker valide. Pour les IA, utilisez « Tester la clé SSH et l’écriture ».");
      return;
    }
    gitToken.value = "";
    gitDialog.close();
    gitDefaults = result;
    project.githubDefault = result.repo;
    if (!["github","both"].includes(project.storage) && !project.move && !project.githubRequest) project.githubRepo = result.repo;
    showGitDefault();
    if ($("editor").open) {
      b2Hint();
      $("briefError").textContent = "";
      $("gitTestStatus").textContent = "Configuration GitHub enregistrée.";
    } else if ($("projectSheet").open) {
      $("projectError").textContent = "";
      showInfo();
    } else notify({ message: "Configuration GitHub enregistrée." });
    await sync();
  } catch (error) {
    if (view === gitView) feedbackGit(error.message, true);
  } finally {
    if (view === gitView) busyGit(false);
  }
}
$("githubCheck").onclick = () => configureGit("test");
$("githubForm").onsubmit = (event) => {
  event.preventDefault();
  configureGit("save");
};
const useGit = () => storageChoice.value === "github";
function updateLargeRoute() {
  const active = storageChoice.value === "both" && $("largeB2").checked;
  $("largeSettings").hidden = $("largeMiB").disabled = !active;
}
$("largeB2").onchange = updateLargeRoute;
storageChoice.onchange = $("routingRule").onchange = updateStorageChoice;
$("gitTest").onclick = async () => {
  const button = $("gitTest");
  button.disabled = true;
  const version = b2Revision;
  $("gitTestStatus").textContent = "Vérification en cours…";
  try {
    await request("storage/test", "POST", {
      storage: "github",
      githubRepo: formRepo,
      existing: form.dataset.edit === "true",
      folder: fields.folder.value,
    });
    if (version === b2Revision) {
      const linked = form.dataset.edit === "true" && ["github", "both"].includes(project?.storage);
      const branch = "projet-" + fields.folder.value.trim();
      $("gitTestStatus").textContent = linked
        ? "Dépôt privé accessible. Branche « " + branch + " » trouvée."
        : "Dépôt privé accessible. La branche « " + branch + " » sera créée à l’enregistrement.";
    }
  } catch (e) {
    if (version === b2Revision) $("gitTestStatus").textContent = e.message;
  } finally {
    button.disabled = false;
  }
};
const historyImport = initImport({ $, node, icon, date, names, request });
function updateStorageChoice() {
  const both = storageChoice.value === "both";
  const skipB2 = useGit() || storageChoice.value === "local";
  $("gitTarget").hidden = !useGit() && !both;
  $("routingPanel").hidden = !both;
  updateLargeRoute();
  $("customPanel").hidden = !both || $("routingRule").value !== "custom";
  $("routingCustom").required = !$("customPanel").hidden;
  $("routingHint").hidden = form.dataset.edit !== "true";
  $("b2").hidden = skipB2;
  if (!skipB2) $("b2").open = true;
  $("reuseOption").hidden = skipB2 || form.dataset.edit === "true" || !["b2","both"].includes(project?.storage);
  if ($("reuseOption").hidden) reuseBucket.checked = false;
  const reuse = reuseBucket.checked;
  $("manualB2").hidden = reuse;
  for (const input of $("manualB2").querySelectorAll("input")) input.disabled = reuse || skipB2;
  fields.bucket.required = !skipB2 && !reuse;
  $("reuseDestination").hidden = !reuse;
  $("b2Mode").textContent = reuse
    ? "Connexion du projet ouvert"
    : fields.bucket.readOnly
      ? "Configuré"
      : "À configurer";
  $("b2").classList.toggle("reused", reuse);
  b2Hint();
}
reuseBucket.onchange = () => {
  $("b2").open = true;
  $("briefError").textContent = "";
  updateStorageChoice();
};
function b2Hint() {
  ++b2Revision;
  const folder = fields.folder.value.trim();
  $("gitTestStatus").textContent = "";
  formRepo = form.dataset.edit === "true" && ["github","both"].includes(project?.storage)
    ? project.githubRepo : project?.githubDefault ?? null;
  $("gitLocation").textContent = formRepo
    ? formRepo + " · projet-" + (folder || "…")
    : "Configurez un dépôt privé avant de créer le projet.";
  $("gitTest").hidden = !formRepo;
  $("prefix").textContent = (folder || "dossier") + "/";
  if (reuseBucket.checked) {
    $("reuseDestination").textContent = folder
      ? "Nouveau dossier · " + project.bucket + "/" + folder + "/"
      : "Indiquez un nouveau dossier racine. Les clés sont déjà enregistrées.";
  }
  $("b2Status").textContent = "";
  $("testB2").disabled = false;
}
fields.folder.oninput = $("b2").oninput = b2Hint;
function forgetB2() {
  fields.keyId.value = fields.applicationKey.value = "";
  b2Hint();
}
$("editor").onclose = () => {
  forgetB2();
  historyImport.reset(null);
};
$("editor").oncancel = event => {
  if (form.inert) event.preventDefault();
};
$("testB2").onclick = async () => {
  const revision = ++b2Revision;
  const data = { existing: form.dataset.edit === "true", testB2:true, folder: fields.folder.value };
  if (reuseBucket.checked) data.reuseBucket = true;
  else {
    for (const k of ["bucket", "endpoint", "keyId", "applicationKey"]) data[k] = fields[k].value;
  }
  $("testB2").disabled = true;
  $("b2Status").className = "";
  $("b2Status").textContent = "Vérification en cours…";
  $("briefError").textContent = "";
  try {
    const result = await request("storage/test", "POST", data);
    if (revision !== b2Revision) return;
    $("b2Status").textContent = result.shared
      ? "Connexion vérifiée. Cette conversation utilisera le bucket partagé dans " +
        data.folder.trim() +
        "/"
      : "Connexion vérifiée. Aucun fichier créé.";
  } catch (e) {
    if (revision !== b2Revision) return;
    $("b2Status").className = "danger";
    $("b2Status").textContent = e.message;
  } finally {
    if (revision === b2Revision) $("testB2").disabled = false;
  }
};
function edit(existing, selection) {
  $("projectSheet").close();
  form.reset();
  form.dataset.edit = existing ? "true" : "false";
  historyImport.reset(existing ? null : project, selection);
  $("briefError").textContent = "";
  $("editorTitle").textContent = existing ? "Objectif du projet" : "Nouvelle conversation";
  $("saveProject").textContent = existing ? "Enregistrer" : "Créer la conversation";
  for (const k of ["title", "objective", "folder", "mode", "bucket", "endpoint"])
    fields[k].value = existing ? (project[k] ?? "") : "";
  storageChoice.value = existing ? project.storage || "local" : "b2";
  for (const option of storageChoice.options)
    option.disabled = existing && !!project.bucket && option.value !== project.storage && option.value !== "both";
  storageChoice.disabled = existing && project.storage === "both";
  $("routingRule").value = existing ? project.routing?.rule ?? "auto" : "auto";
  $("largeB2").checked = !!(existing && project.routing?.largeMiB);
  $("largeMiB").value = existing && project.routing?.largeMiB || 64;
  $("routingCustom").value = existing ? project.routing?.custom ?? "" : "";
  if (useGit()) fields.bucket.value = "";
  fields.folder.readOnly = existing && !!project.objective;
  fields.bucket.readOnly = existing && ["b2","both"].includes(project.storage);
  $("b2").open = !!fields.bucket.value;
  reuseBucket.checked = false;
  $("reuseOption").hidden = existing || !project?.bucket;
  $("reuseSource").textContent = $("reuseOption").hidden ? "" : project.title + " · " + project.bucket;
  $("b2Hint").textContent = fields.bucket.readOnly
    ? (project.endpoint ? "Clés enregistrées. " : "Connexion existante via les secrets Cloudflare. ") +
      "Laissez les deux clés vides pour les conserver. Pour les remplacer, renseignez l’endpoint et les deux clés."
    : "Les clés sont chiffrées à l’enregistrement et restent invisibles aux agents. Vérifiez vos plafonds B2.";
  updateStorageChoice();
  $("editor").showModal();
  $("editor").scrollTop = 0;
}
$("newProject").onclick = () => edit(false);
$("editProject").onclick = () => edit(true);
form.onsubmit = async (e) => {
  e.preventDefault();
  const existing = form.dataset.edit === "true";
  const data = Object.fromEntries(new FormData(form));
  if (storageChoice.value !== "local") data.storage = storageChoice.value;
  if (useGit() || data.storage === "both") data.githubRepo = formRepo;
  if (data.storage === "both") Object.assign(data,{rule:$("routingRule").value, custom:$("routingCustom").value, largeMiB:$("largeB2").checked ? Number($("largeMiB").value) : 0});
  if (reuseBucket.checked) data.reuseBucket = true;
  if ([data.bucket, data.endpoint, data.keyId, data.applicationKey].some(Boolean)) $("b2").open = true;
  $("saveProject").disabled = true;
  $("briefError").textContent = "";
  try {
    historyImport.prepare(data);
    form.inert = true;
    const progress = $("copyProgress");
    progress.hidden = !data.history;
    progress.textContent = "Préparation de la copie…";
    if (data.history) progress.scrollIntoView({ block: "nearest" });
    let result = await request(existing ? "project" : "projects", "POST", data);
    while (result.ticket) {
      progress.textContent = "Copie · Fichier " + (result.done + 1) + " sur " + result.total +
        ". Gardez cette fenêtre ouverte.";
      result = await request("projects/import", "POST", { ticket: result.ticket });
    }
    forgetB2();
    if (existing && result.id === projectId) {
      $("editor").close();
      location.reload();
    } else go(result.id, true);
  } catch (e) {
    $("briefError").textContent = e.message;
  } finally {
    form.inert = false;
    $("copyProgress").hidden = true;
    $("saveProject").disabled = false;
  }
};
const jobStates = {
  queued: "En attente",
  running: "En production",
  done: "Livré",
  failed: "Échec",
  cancelled: "Annulé",
};
function brainSummary(p) {
  if (p.state !== "running") return states[p.state];
  if (p.alert) return "À relancer";
  if (p.work?.waitFor.length) {
    const roles = new Set(
      p.jobs.filter((j) => p.work.waitFor.includes(j.id)).map((j) => names[j.assignee]),
    );
    return "En attente de " + [...roles].join(" et ");
  }
  if (p.work?.resumed) return "À reprendre";
  return p.work?.task || "En cours";
}
// Le fil courant ne transporte que l’identifiant de la dernière tâche archivée.
let taskPage = null;
function resetTasks(head = null) {
  taskPage = head ? { head, before: null, busy: false, loaded: false } : null;
  $("workHistory").hidden = !head;
  if (!head) $("workHistory").open = false;
  $("workEntries").replaceChildren();
  $("workScroll").scrollTop = 0;
  $("workStatus").textContent = "";
  $("workMore").hidden = true;
}
async function loadTasks() {
  const page = taskPage;
  if (!page || page.busy || (page.loaded && !page.before)) return;
  page.busy = true;
  $("workMore").hidden = true;
  $("workStatus").textContent = "Chargement des tâches…";
  try {
    const data = await request("work-history" + (page.before ? "?before=" + page.before : ""));
    if (taskPage !== page) return;
    for (const task of data.items) {
      const row = node("li");
      const time = node("time", date(task.updated));
      time.dateTime = new Date(task.updated).toISOString();
      const entry = node("details");
      entry.append(node("summary", task.task), node("small", "Suite envisagée à ce moment · " + task.next));
      row.append(time, entry);
      $("workEntries").append(row);
    }
    page.loaded = true;
    page.before = data.before;
    $("workStatus").textContent = "";
    $("workMore").textContent = "Voir les tâches plus anciennes";
    $("workMore").hidden = !page.before;
  } catch (error) {
    if (taskPage !== page) return;
    $("workStatus").textContent = error.message;
    $("workMore").textContent = "Réessayer";
    $("workMore").hidden = false;
  } finally {
    page.busy = false;
  }
}
$("workHistory").ontoggle = () => {
  if ($("workHistory").open && !taskPage?.loaded) loadTasks();
};
$("workMore").onclick = loadTasks;

function production(p) {
  const work = p.work;
  $("brainNow").textContent =
    p.state === "running" && work?.task && !work.resumed && !work.waitFor.length && !p.alert
      ? "En cours"
      : brainSummary(p);
  const finished = p.state === "done";
  $("workLabel").textContent = work
    ? (p.state === "running" ? "Tâche en cours" : "Dernière tâche") + " · " + date(work.updated)
    : "";
  $("workText").textContent = work?.task || "Les tâches de Cerveau apparaîtront ici.";
  $("workPlan").hidden = !work;
  $("workPlanLabel").textContent = finished ? "Dernière suite prévue" : "Suite prévue";
  $("workNext").textContent = work?.next || "";
  if (taskPage?.head !== (p.workHistoryHead ?? undefined)) {
    resetTasks(p.workHistoryHead);
    if ($("workHistory").open) loadTasks();
  }
  const waiting = work?.waitFor.map((id) => p.jobs.find((job) => job.id === id)?.ref || "#" + id);
  const reasons = {
    done: "Média disponible",
    failed: "Échec de production",
    admin: "Nouvelle consigne",
    mention: "Cerveau mentionné",
    muse_stopped: "Veille de Muse arrêtée",
    twin_stopped: "Twin à réactiver",
    twin_late: "Twin sans contact",
    muse_late: "Muse sans contact",
  };
  $("workReason").textContent = waiting?.length
    ? "En attente de " + waiting.join(", ")
    : reasons[work?.reason] || "";
  const active = p.jobs.filter((j) => ["queued", "running"].includes(j.state));
  const running = active.filter((j) => j.state === "running").length;
  $("jobCount").textContent = running + " en production · " + (active.length - running) + " en attente";
  const credits = p.flowCredits;
  $("flowCredits").textContent =
    "Google Flow Music · " +
    (!credits
      ? "Aucun relevé de Muse"
      : (credits.remaining === null
          ? "Solde indisponible"
          : credits.remaining.toLocaleString("fr-FR") + " crédits restants") +
        " · " +
        date(credits.time) +
        (credits.job ? " · Demande #" + credits.job : ""));
  $("twinPanel").hidden = !p.twinEnabled;
  for (const [prefix, name, stopped, late, last, toggle] of [
    ["watch", "Muse", p.watchStopped, p.watchLate, p.muse, "toggleWatch"],
    ["twin", "Twin", p.twinStopped, p.twinLate, p.twin, "toggleTwin"],
  ]) {
    $(prefix + "Clock").textContent = stopped
      ? "Arrêtée"
      : late
        ? "À reconnecter"
        : !last
          ? "À connecter"
          : "Prochain passage prévu vers " + new Date(p[prefix + "Next"] ?? last + 90000).toLocaleTimeString("fr-FR");
    $(prefix + "State").textContent = stopped
      ? "Veille arrêtée"
      : late
        ? "Passage manqué · dernier contact à " + new Date(last).toLocaleTimeString("fr-FR")
        : last
          ? "Dernier passage à " + new Date(last).toLocaleTimeString("fr-FR")
          : "En attente du premier passage";
    $(toggle).textContent = stopped ? "Réactiver la veille" : "Arrêter la veille";
    $("restart" + name).hidden = stopped || (last && !late);
    $(prefix + "Help").textContent = stopped
      ? "Les demandes sont conservées. Après réactivation, relancez " +
        name +
        " si sa session est terminée."
      : name +
        " vérifie les demandes toutes les 3 min avant le démarrage de Cerveau, puis toutes les 1 min 30. En cas de perte de contact, vérification toutes les 30 min pendant 5 h, puis toutes les 3 min. L’arrêt est transmis au prochain passage.";
  }
  const list = $("jobList");
  const key = JSON.stringify(p.jobs);
  if (list.dataset.key === key) return;
  list.dataset.key = key;
  const expanded = new Set([...list.querySelectorAll("details[open]")].map((d) => d.dataset.id));
  list.replaceChildren();
  if (!p.jobs.length) list.append(node("small", "Aucune demande de génération."));
  for (const j of p.jobs) {
    const row = node("details", null, "job");
    row.dataset.id = String(j.id);
    row.open = expanded.has(row.dataset.id);
    const head = node("summary", null);
    head.append(
      node("strong", j.ref),
      node("span", names[j.assignee] + " · " + jobKinds[j.kind]),
      node(
        "b",
        j.state === "running" && j.percent != null ? j.percent + " %" : jobStates[j.state],
        j.state,
      ),
    );
    row.append(
      head,
      node("p", j.request),
      node("small", date(j.updated) + (j.detail ? " · " + j.detail : "")),
    );
    if (j.images?.length) row.append(referenceGallery(j.images));
    if (j.state === "running" && j.stage) {
      row.append(node("div", j.stage, "jobStage"));
      if (j.percent !== null) {
        const meter = node("progress", null);
        meter.max = 100;
        meter.value = j.percent;
        meter.setAttribute("aria-label", "Progression de " + j.ref);
        row.append(meter);
      }
    }
    if (j.file) {
      const file = node("a", "Ouvrir le fichier #" + j.file, "fileRow");
      file.href = scoped("files/" + j.file);
      file.append(icon("download"));
      row.append(file);
    }
    list.append(row);
  }
}
$("toggleWatch").onclick = () => toggleProducer("toggleWatch", "muse", project.watchStopped);
$("toggleTwin").onclick = () => toggleProducer("toggleTwin", "twin", project.twinStopped);
async function toggleProducer(id, agent, stopped) {
  const button = $(id);
  button.disabled = true;
  $("projectError").textContent = "";
  try {
    project = await request(agent, "POST", { stop: !stopped });
    showInfo();
    await sync();
  } catch (e) {
    $("projectError").textContent = e.message;
  } finally {
    button.disabled = false;
  }
}
let sshPending = null;
const sshDialog = $("sshDialog");
sshDialog.onclose = () => {
  const pending = sshPending;
  sshPending = null;
  $("sshForm").reset();
  $("sshPrivate").value = "";
  $("sshPrivate").disabled = projectPair.generate.disabled = $("sshSubmit").disabled = false;
  pending?.resolve(sshDialog.returnValue === "ok" && pending.epoch === epoch);
};
function githubAccess(action, agent = "A") {
  const p = project;
  if (action === "message" && (p.storage !== "github" || p.deployAuthorized)) return true;
  const move = action === "request";
  if (move && p.storage !== "b2") throw Error("Le déplacement vers GitHub concerne un projet sur B2.");
  if (!p.githubRepo) throw Error("Configurez le dépôt GitHub dans Accès API.");
  if (p.move || p.githubRequest) throw Error("Un déplacement est déjà demandé ou en cours.");
  if (sshPending) return false;
  $("sshForm").reset();
  $("sshError").textContent = "";
  $("sshTitle").textContent = move ? "Confier le transfert à une IA" : "Accès SSH des IA";
  $("sshTarget").textContent = p.githubRepo + " · " + (p.githubBranch || "projet-" + p.folder);
  $("sshSource").textContent = "Source · " + p.bucket + "/" + p.folder + "/. Arrêtez les envois directs sur B2. Le Worker suspendra le travail en cours pendant le déplacement.";
  $("sshAgentRow").hidden = $("sshDeleteRow").hidden = !move;
  $("sshDelete").required = move;
  $("sshAgent").replaceChildren(...agents.map(a => {
    const option = new Option(names[a.id] + (a.created ? "" : " · sans token"), a.id);
    option.disabled = !a.created;
    return option;
  }));
  $("sshAgent").value = agent;
  showSSHKey(p.githubRepo, p.deployRevision);
  $("sshSubmit").textContent = move ? "Envoyer la demande" :
    action === "message" ? "Autoriser et envoyer" : "Autoriser l’accès";
  sshDialog.returnValue = "";
  sshDialog.showModal();
  return new Promise(resolve => {
    sshPending = { resolve, epoch, data: { action: move ? "request" : "grant",
      repo: p.githubRepo, folder: p.folder, revision: p.deployRevision } };
  });
}
$("sshForm").onsubmit = async e => {
  e.preventDefault();
  const view = sshPending;
  if (!view || $("sshSubmit").disabled) return;
  projectPair.generate.disabled = $("sshSubmit").disabled = true;
  $("sshError").textContent = "";
  try {
    const result = await request("github/agents", "POST", {
      ...view.data, agent: $("sshAgent").value, deployKey: $("sshPrivate").value.trim(),
      confirm: $("sshAllow").checked, deleteVerifiedSource: $("sshDelete").checked,
    });
    if (view !== sshPending || view.epoch !== epoch || !sshDialog.open) return;
    project = result;
    sshDialog.close("ok");
    if ($("projectSheet").open) showInfo();
    if (view.data.action === "request") notify({ message: "Demande envoyée à " + names[result.githubRequest.agent] + "." });
    sync();
  } catch (error) {
    if (view === sshPending) $("sshError").textContent = error.message;
  } finally {
    if (view === sshPending) projectPair.generate.disabled = $("sshSubmit").disabled = false;
  }
};
async function manageSSH(move) {
  const p = project;
  try {
    if (move ? !p.githubRequest : !p.deployAuthorized) return await githubAccess(move ? "request" : "grant");
    if (!confirm(move ? "Retirer la demande de déplacement ?" :
      "Couper la distribution de cette clé à ce projet ? Pour invalider les copies déjà reçues, retirez aussi la clé publique sur GitHub.")) return;
    project = await request("github/agents", "POST", {
      action: "withdraw", repo: p.githubRepo, folder: p.folder, revision: p.deployRevision,
    });
    showInfo();
    await sync();
  } catch (error) {
    $("projectError").textContent = error.message;
  }
}
$("moveAgent").onclick = () => manageSSH(true);
$("sshManage").onclick = () => manageSSH(false);

function remaining(seconds) {
  if (!Number.isFinite(seconds)) return "Mesure du temps restant…";
  if (seconds < 60) return "Environ " + seconds + " s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return "Environ " + minutes + " min " + (seconds % 60) + " s";
  return "Environ " + Math.floor(minutes / 60) + " h " + (minutes % 60) + " min";
}

let moveAction = "", moveRevision = 0;
function moveProgress(move) {
  $("moveMeter").hidden = !move;
  if ($("moveMeter").hidden) return;
  const measured = Number.isFinite(move?.percent);
  const title = move?.paused ? (move.busy ? "Pause demandée…" : "En pause") :
    move.retryAt ? "Nouvelle tentative prévue" :
    !move.background && move.phase !== "done" ? "À reprendre" :
    !measured ? "Inventaire en cours…" : move.phase === "done" ? "Déplacement terminé" : "Déplacement vers GitHub";
  $("moveStatus").textContent = title;
  $("movePercent").textContent = measured ? move.percent + " %" : "";
  if (measured) $("moveBar").value = move.percent;
  else $("moveBar").removeAttribute("value");
  const count = move?.total ?? 0;
  let detail = count + (count === 1 ? " version" : " versions");
  if (measured) {
    const fmt = n => n.toLocaleString("fr-FR", { maximumFractionDigits: 1 });
    detail = "Copies " + move.copied + "/" + count + " · Contrôles " + move.verified + "/" + count;
    if (move.bytes) {
      const unit = move.bytes >= 1048576 ? 1048576 : move.bytes >= 1024 ? 1024 : 1;
      detail += " · " + fmt(move.verifyBytes / unit) + " / " + fmt(move.bytes / unit) +
        (unit === 1 ? " o" : unit === 1024 ? " Kio" : " Mio");
    }
    if (move.phase === "clean") detail += " · Nettoyage B2 " + move.cleaned + "/" + count;
    else if (move.copying || move.checking)
      detail += " · " + move.copying + " en copie et " + move.checking + " en contrôle";
  }
  $("moveCounts").textContent = detail;
  $("moveTiming").textContent = move.retryAt ? "Nouvel essai à " + new Date(move.retryAt).toLocaleTimeString("fr-FR") :
    move.paused ? "Estimation suspendue" :
    move?.phase === "done" ? "Versions contrôlées et nettoyage terminé" :
    remaining(move?.etaSeconds) + (move?.etaSeconds ? " avant la fin" : "");
}
function showMove(p) {
  const move = p.move;
  const pendingPause = moveAction === "pause" || (move?.paused && move.busy);
  const canPause = move && !move.paused && (move.background || move.busy);
  const control = $("moveGit");
  control.disabled = !!moveAction || !!pendingPause ||
    (!move && (!p.githubRepo || p.state === "running" || !!p.githubRequest));
  control.textContent = pendingPause ? "Pause demandée…" :
    moveAction === "start" ? "Démarrage…" :
    moveAction === "resume" ? "Reprise…" :
    canPause ? "Mettre en pause le transfert" :
    move ? "Reprendre le déplacement" : "Déplacer vers GitHub";
  control.onclick = () => runMove(canPause ? "pause" : move ? "resume" : "start");
  projectTest(p.githubRepo, p.deployRevision, false,
    JSON.stringify([p.ssh, p.watchStopped, p.twinStopped, agents.map(agent => agent.created)]));
  $("sshPanel").hidden = !["github","both"].includes(p.storage) || !!p.move;
  $("scopePanel").hidden = p.storage !== "b2" || !!p.move;
  $("scopeText").textContent = p.bucketWide ? "Accès étendu demandé. Les buckets partagés restent cloisonnés." : "Accès limité au dossier " + p.folder + "/ via le Worker.";
  $("scopeButton").textContent = p.bucketWide ? "Restreindre au dossier" : "Autoriser explicitement le bucket entier";
  $("sortPanel").hidden = p.storage !== "both";
  $("sortField").hidden = !!p.routing?.request;
  $("sortExplanation").textContent = p.routing?.request ? "Tri demandé · Cerveau doit être actif pour le réaliser." :
    p.routing?.rule === "custom" ? p.routing.custom : "Code et documentation sur GitHub. Médias et livrables sur B2.";
  $("sortRequest").textContent = p.routing?.request ? "Retirer la demande de tri" : "Demander le tri à Cerveau";
  if ($("sortInstructions").dataset.project !== String(p.id)) {
    $("sortInstructions").dataset.project = p.id;
    $("sortInstructions").value = "Applique la règle du projet. Place les fichiers souvent modifiés et la documentation sur GitHub, les médias et les livrables sur B2.";
    if (p.routing?.rule === "custom") $("sortInstructions").value = "Applique ma règle personnalisée à tous les fichiers du projet.";
  }
  $("sshStatus").textContent = p.deployAuthorized ? "Clé du dépôt accessible aux IA de ce projet." :
    p.storage === "both" ? "Le Worker limite les opérations à la branche du projet. L’accès SSH direct est facultatif et couvre tout le dépôt." : "Avant le premier message, autorisez une clé dédiée à ce dépôt.";
  $("sshManage").textContent = p.deployAuthorized ? "Retirer l’accès SSH" : "Autoriser l’accès SSH";
  $("moveAgent").hidden = !!p.move || !!moveAction;
  $("moveAgentStatus").hidden = !p.githubRequest && (!!p.move || !!moveAction);
  $("moveAgent").disabled = !p.githubRepo;
  $("moveAgent").textContent = p.githubRequest ? "Retirer la demande" : "Demander à une IA";
  $("moveAgentStatus").textContent = p.githubRequest
    ? (p.move ? "Transfert confié à " : "Demande en attente · ") + names[p.githubRequest.agent]
    : "Vous pouvez aussi saisir /github dans le fil. L’IA doit être active pour lancer le transfert.";
  $("movePanel").hidden = p.storage !== "b2" && !move && !p.lastMove;
  $("moveActions").hidden = $("moveDescription").hidden = !!p.lastMove;
  $("moveHeading").textContent = p.lastMove ? "Déplacement vers GitHub" : "Déplacer vers GitHub";
  $("moveLocation").textContent = p.githubRepo
    ? p.githubRepo + " · projet-" + p.folder
    : "Dépôt GitHub à configurer";
  $("moveHelp").textContent = p.lastMove ? "Terminé le " + date(p.lastMove.finished) :
    pendingPause ? "Pause demandée. Les opérations déjà lancées peuvent se terminer." :
    move?.paused ? "Progression enregistrée. Gardez les fichiers source et la branche inchangés." :
    move?.background ? "Le transfert continue en arrière-plan. Vous pouvez fermer cette page. Ne modifiez ni le dossier B2 ni la branche." :
    move ? "Reprenez ce déplacement pour le poursuivre en arrière-plan." :
    moveAction === "start" ? "Attendez la confirmation du démarrage avant de fermer cette page." :
    !p.githubRepo ? "Cliquez sur Configurer GitHub pour choisir le dépôt de destination." :
    p.state === "running" ? "Mettez le projet en pause pour le déplacer." :
    "Arrêtez les envois directs vers B2. Une fois le transfert lancé, vous pourrez fermer cette page.";
  $("moveIssue").textContent = move?.issue ?? "";
  $("moveIssue").hidden = !move?.issue;
  $("moveCancel").hidden = !!moveAction || !!canPause || !!move?.busy || !move;
  $("moveCancel").textContent =
    p.move?.phase === "clean" ? "Conserver le reste sur B2" : "Annuler le déplacement";
  moveProgress(move ?? p.lastMove);
}
async function runMove(action) {
  if (moveAction) return;
  const p = project,
    version = epoch;
  if (
    action === "start" &&
    !confirm(
      "Déplacer " +
        p.bucket +
        "/" +
        p.folder +
        "/ vers " +
        p.githubRepo +
        " (projet-" +
        p.folder +
        ") ? Après vérification, toutes les versions du dossier B2 seront définitivement supprimées.",
    )
  )
    return;
  if (
    action === "keep" &&
    !confirm(
      "Terminer sans supprimer les versions B2 restantes ? Le projet utilisera GitHub et les versions B2 déjà supprimées ne seront pas restaurées.",
    )
  )
    return;
  moveAction = action;
  showMove(p);
  $("projectError").textContent = "";
  try {
    const result = await request("storage/move", "POST", {
      action, background: true, moveId: p.move?.moveId, folder: p.folder, repo: p.githubRepo,
    });
    if (version !== epoch) return;
    moveRevision++;
    project.move = result.cancelled || result.phase === "done" ? null : result;
  } catch (e) {
    if (version === epoch) $("projectError").textContent = e.message;
  } finally {
    moveAction = "";
    if (version === epoch) {
      showMove(project);
      await sync();
    }
  }
}
$("moveCancel").onclick = () => runMove(project.move?.phase === "clean" ? "keep" : "cancel");
async function storageAction(route, data) {
  const version = epoch;
  $("projectError").textContent = "";
  try {
    const saved = await request("storage/"+route, "POST", data);
    if (version === epoch) {
      project = saved;
      showInfo();
      await sync();
    }
  } catch (e) {
    if (version === epoch) $("projectError").textContent = e.message;
  }
}
$("scopeButton").onclick = () => {
  const allow = !project.bucketWide;
  if (!confirm(allow ? "Autoriser Cerveau à dépasser le dossier et à recevoir les droits de la clé B2 pour ce bucket dédié ? Une session native déjà délivrée reste valide jusqu’à son expiration." :
    "Restreindre les prochains accès au dossier du projet ? Les sessions natives déjà délivrées restent valides jusqu’à expiration.")) return;
  storageAction("scope",{allow,folder:project.folder,confirm:true});
};
$("sortRequest").onclick = () => {
  if (project.routing.request) return storageAction("sort",{action:"cancel"});
  const instructions = $("sortInstructions").value.trim();
  if (!instructions) return $("sortInstructions").focus();
  if (confirm("Autoriser Cerveau à déplacer les fichiers dans " + project.folder + "/ et la branche " +
    project.githubBranch + " uniquement ? Les originaux vérifiés sont masqués sur B2 ou retirés de la branche avec historique. Les doublons sont conservés."))
    storageAction("sort",{instructions,confirm:true});
};
function showInfo() {
  const p = project;
  production(p);
  $("projectTitle").textContent = p.title;
  $("projectState").textContent =
    labels[p.mode] + " · " + states[p.state] + (p.approved ? " · Version autorisée" : "");
  const objective = p.objective || "Aucun objectif défini.";
  if ($("mission").textContent !== objective) $("mission").textContent = objective;
  $("editObjective").hidden = !p.objective;
  $("activity").textContent =
    "Cerveau · " +
    (p.last ? date(p.last) : "Aucune activité enregistrée") +
    "\nMuse · " +
    (p.muse ? "dernière veille le " + date(p.muse) : "En attente de la première veille") +
    (p.twinEnabled
      ? "\nTwin · " +
        (p.twin ? "dernière veille le " + date(p.twin) : "En attente de la première veille")
      : "");
  $("sessionInfo").hidden = !p.session;
  $("sessionInfo").textContent = p.session
    ? (p.alert ? "Contact perdu · dernière session commencée le " : "Session de Cerveau depuis le ") +
      date(p.session.started) +
      " · " +
      (p.alert ? "" : p.session.minutes + " min · ") +
      p.session.calls +
      " appels au Worker" +
      (!p.alert && p.session.prolonged ? " · Session longue, aucune interruption imposée." : "")
    : "";
  $("restart").hidden = !p.alert;
  if (p.alert) {
    const saved = p.notes.find((n) => n.name === "REPRISE.md");
    $("restartText").textContent =
      (p.reminded
        ? "Rappel · " + date(p.reminded) + " — Relancez Cerveau avec son prompt habituel."
        : "Cerveau est silencieux depuis plus de dix minutes. Vérifiez sa session avant de le relancer.") +
      (saved
        ? " Dernière sauvegarde de REPRISE.md le " + date(saved.edited) + "."
        : " Aucune note REPRISE.md. Cerveau pourra relire les échanges.");
  } else $("restartFeedback").textContent = "";
  showMove(p);
  $("rootPath").textContent =
    p.storage === "both" ? "GitHub · " + p.githubRepo + " · " + p.githubBranch + " et B2 · " + p.bucket + "/" + p.folder + "/" :
    p.storage === "github"
      ? "GitHub · " + p.githubRepo + " · " + p.githubBranch
      : p.bucket
        ? "Backblaze B2 · " + p.bucket + "/" + p.folder + "/"
        : p.folder + "/ · Stockage local. Choisissez B2 ou GitHub dans les paramètres.";
  $("editProject").hidden = p.state === "running" || !!p.routing?.request;
  $("editProject").textContent = p.state === "review" ? "Demander une révision" : "Paramètres";
  const button = $("transition");
  button.hidden = !p.objective;
  button.textContent =
    p.state === "review"
      ? "Autoriser la version finale"
      : ["done", "paused"].includes(p.state)
        ? "Réactiver"
        : "Mettre en pause";
  button.dataset.state =
    p.state === "review" ? "approve" : ["done", "paused"].includes(p.state) ? "ready" : "paused";
  $("browse").hidden = !p.bucket;
  const key = JSON.stringify(p.notes);
  if ($("notebook").dataset.key !== key) {
    $("notebook").dataset.key = key;
    $("notebook").replaceChildren(
      ...p.notes.map((note) => {
        const b = node("button", null, "fileRow");
        b.append(node("span", note.name), node("small", date(note.edited)), icon("eye"));
        b.onclick = () => openNote(note.name);
        return b;
      }),
    );
    if (!p.notes.length) $("notebook").append(node("small", "Aucune note enregistrée."));
  }
}
let originalObjective;
function objectiveEditor(open) {
  $("objectiveView").hidden = $("projectActions").hidden = open;
  $("objectiveForm").hidden = !open;
  $("objectiveError").textContent = "";
  originalObjective = open ? project.objective : null;
  $("objectiveText").value = originalObjective ?? "";
  if (open) $("objectiveText").focus();
  else if ($("projectSheet").open) $("editObjective").focus();
}
$("editObjective").onclick = () => objectiveEditor(true);
$("cancelObjective").onclick = $("projectSheet").onclose = () => objectiveEditor(false);
$("objectiveForm").onsubmit = async (e) => {
  e.preventDefault();
  const version = epoch;
  const input = $("objectiveText");
  const save = $("saveObjective");
  const cancel = $("cancelObjective");
  save.disabled = cancel.disabled = input.readOnly = true;
  $("objectiveError").textContent = "";
  try {
    const result = await request("project/objective", "POST", {
      objective: input.value,
      previous: originalObjective,
    });
    if (version !== epoch) return;
    project.objective = result.objective;
    showInfo();
    objectiveEditor(false);
    await sync();
  } catch (error) {
    if (version === epoch) $("objectiveError").textContent = error.message;
  } finally {
    save.disabled = cancel.disabled = input.readOnly = false;
  }
};
function openInfo() {
  projectTest("", null, true);
  $("museFeedback").textContent = $("twinFeedback").textContent = "";
  $("projectError").textContent = "";
  showInfo();
  $("projectSheet").showModal();
  $("projectSheet").scrollTop = 0;
}
$("infoProject").onclick = $("detailsProject").onclick = openInfo;
$("watchBanner").onclick = (event) => {
  openInfo();
  $("workHistory").open = !!taskPage && (!!event.target.closest("#brainLane") || event.target === $("watchBanner"));
  $("production").scrollIntoView({ block: "start" });
};
$("transition").onclick = async () => {
  const b = $("transition"),
    state = b.dataset.state;
  if (state === "approve" && !confirm("Autoriser Cerveau à réaliser la version finale de ce projet ?"))
    return;
  b.disabled = true;
  try {
    project = await request("state", "POST", { state });
    showInfo();
    await sync();
    if (state === "approve")
      $("projectError").textContent =
        "Validation enregistrée. Si Cerveau est arrêté, relancez-le avec le même prompt.";
  } catch (e) {
    $("projectError").textContent = e.message;
  } finally {
    b.disabled = false;
  }
};
async function openNote(name) {
  const version = epoch;
  try {
    const note = await request("notes?name=" + encodeURIComponent(name));
    if (version !== epoch || !$("projectSheet").open) return;
    $("noteTitle").textContent = note.name;
    $("markdown").textContent = note.text;
    noteUrl = URL.createObjectURL(new Blob([note.text], { type: "text/markdown" }));
    $("downloadNote").href = noteUrl;
    $("downloadNote").download = note.name;
    $("reader").showModal();
  } catch (e) {
    $("projectError").textContent = e.message;
  }
}
$("reader").onclose = () => {
  URL.revokeObjectURL(noteUrl);
  $("downloadNote").removeAttribute("href");
  $("markdown").textContent = "";
};
const activity = initActivity({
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
});
const composer = initComposer({
  names,
  $,
  node,
  icon,
  request,
  show,
  githubAccess,
  uploaded(folder, success) {
    explorer.uploaded(folder, success);
  },
  sent() {
    $("search").value = $("who").value = "";
    if (tab === "chat") render(true);
    sync();
  },
});

const thread = initThread({
  $,
  node,
  icon,
  names,
  request,
  notify,
  composer,
  entry,
  discardRow,
  getItems: () => items,
});
const explorer = initExplorer({
  create: selection => edit(false, selection),
  $,
  node,
  icon,
  request,
  scoped,
  show,
  names,
  date,
  attach: composer.attachRemote,
  previewFile,
  markedText,
});

function disconnected() {
  wideChat(false);
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
  thread.reset();
  composer.reset();
  explorer.reset();
  activity.reset();
  reads = [];
  form.reset();
  for (const field of ["title", "objective", "folder", "endpoint", "bucket"]) fields[field].value = "";
  forgetB2();
  $("reuseSource").textContent = $("reuseDestination").textContent = "";
  $("briefError").textContent = "";
  project = null;
  gitDefaults = null;
  resetGit();
  gitPair.render("", null, null);
  projectPair.render("", null, null);
  projectTest("", null, true);
  $("sshPrivate").value = $("sshSource").textContent = $("sshTarget").textContent = "";
  $("sshError").textContent = $("moveAgentStatus").textContent = "";
  formRepo = null;
  $("githubSummary").textContent = $("gitLocation").textContent = $("moveLocation").textContent = "";
  projectKey = "";
  $("notebook").removeAttribute("data-key");
  $("jobList").removeAttribute("data-key");
  resetTasks();
  for (const id of [
    "mission",
    "noteTitle",
    "projectState",
    "projectError",
    "modeTitle",
    "notebook",
    "projectTitle",
    "projects",
    "activity",
    "brainSummary",
    "museSummary",
    "twinSummary",
    "twinFeedback",
    "twinClock",
    "twinState",
    "twinHelp",
    "workText",
    "workLabel",
    "workReason",
    "workNext",
    "flowCredits",
    "watchClock",
    "brainNow",
    "jobCount",
    "watchState",
    "watchHelp",
    "museFeedback",
    "jobList",
    "sessionInfo",
    "restartText",
    "restartFeedback",
    "remote",
    "stationTitle",
    "progress",
    "rootPath",
    "alertAction",
    "clientRoot",
    "markdown",
  ])
    $(id).replaceChildren();
  ++epoch;
  clearTimeout(timer);
  $("promptDialog").close();
  clearTokens();
  $("viewer").close();
  $("large").removeAttribute("src");
  clearQuestions();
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
  for (const row of [...$("list").children]) discardRow(row);
  tab = "chat";
  drafts.clear();
  $("notice").hidden = true;
  $("cards").replaceChildren();
  $("search").value = $("who").value = "";
  items = [];
  agents = [];
  pending = previous = false;
}

async function request(path, method = "GET", data, headers = {}) {
  const json = !(data instanceof FormData || data instanceof Blob);
  const timeout =
    path === "storage/move" || (path.startsWith("storage/upload?") && path.includes("&finish="))
      ? 900000
      : data instanceof Blob || path === "projects/import"
        ? 180000
        : data instanceof FormData || ["github", "github/ssh-test", "storage/test", "project", "projects", "messages"].includes(path)
          ? 45000
          : 15000;
  const res = await fetch(scoped(path), {
    method,
    headers: { "X-Salon": "dashboard", ...(json && { "Content-Type": "application/json" }), ...headers },
    body: json ? JSON.stringify(data) : data,
    signal: AbortSignal.timeout(timeout),
  });
  const result = await res.json();
  if (res.status === 401 && path !== "login") {
    disconnected();
    throw new Error("Connexion requise");
  }
  if (res.status === 404 && (path === "events" || path.startsWith("events?after=")) && projectId !== 1)
    location.replace("/");
  if (!res.ok) throw new Error(result.error || "Erreur de connexion");
  return result;
}

function notify(error) {
  clearTimeout(toast);
  $("notice").textContent = error.message;
  $("notice").hidden = false;
  toast = setTimeout(() => ($("notice").hidden = true), 5000);
}

// Le même bandeau garde les statuts et le chronomètre lors d’un redimensionnement.
const desktop = matchMedia("(min-width: 821px)");
const panelHeading = document.querySelector(".panel .heading");
const chatFilters = document.querySelector("#history .filters");
const wide = $("wideChat");
function wideChat(enabled) {
  const box = $("scroll");
  const atEnd = box.scrollHeight - box.clientHeight - box.scrollTop < 5;
  $("workspace").classList.toggle("wideChat", enabled);
  if (atEnd) end();
  wide.title = enabled ? "Rétablir la vue normale" : "Agrandir la conversation";
  wide.setAttribute("aria-label", wide.title);
  wide.querySelector("use").setAttribute("href", enabled ? "#shrink" : "#expand");
}
function layoutChat() {
  wideChat(false);
  if (desktop.matches) {
    document.querySelector(".station").append($("watchBanner"));
    panelHeading.insertBefore(chatFilters, wide);
  } else {
    panelHeading.before($("watchBanner"));
    $("history").prepend(chatFilters);
  }
}
desktop.addEventListener("change", layoutChat);
layoutChat();
wide.onclick = () => wideChat(!$("workspace").classList.contains("wideChat"));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !event.defaultPrevented &&
      $("workspace").classList.contains("wideChat") && !document.querySelector("dialog[open]"))
    wideChat(false);
});

function show(name) {
  if (name !== "chat") wideChat(false);
  if (tab !== name) pausePlayers($("workspace"));
  tab = name;
  composer.update(project, tab);
  for (const btn of document.querySelectorAll("[data-tab]")) {
    btn.setAttribute("aria-current", String(btn.dataset.tab === tab));
    if (btn.dataset.tab === tab) $("title").textContent = btn.querySelector("span").textContent;
  }
  $("history").hidden = tab !== "chat";
  explorer.update(project, tab);
  $("questions").hidden = tab !== "ask";
  if (tab === "ask" && loadedRevision !== inbox.revision) loadQuestions();
  $("access").hidden = tab !== "key";
  cards();
  if (!$("history").hidden) render(true);
}

function enlarge(src, label) {
  $("imageTitle").textContent = label;
  $("large").alt = label;
  $("large").src = src;
  $("viewer").showModal();
}

function pausePlayers(root, except) {
  for (const player of root.querySelectorAll("video,audio")) if (player !== except) player.pause();
}

// Ne pas lancer un chargement B2 pour chaque lecteur de l’historique.
const lazyPlayers =
  "IntersectionObserver" in window
    ? new IntersectionObserver(
        (entries) => {
          for (const { target, isIntersecting } of entries) {
            if (!isIntersecting || !target.isConnected) continue;
            lazyPlayers.unobserve(target);
            target.src = target.dataset.src;
          }
        },
        { rootMargin: "160px" },
      )
    : null;

function attachment(part, link) {
  const type = part.image ? "image/legacy" : previewType(part.name);
  if (!type) return link;
  return mediaCard(part, link, type.split("/")[0]);
}

function mediaCard(part, link, kind) {
  const src = scoped((part.image ? "images/" : "media/") + part.id);
  const title = part.label || part.name;
  const card = node("div", null, "attachment " + kind);
  const media = node(kind === "image" ? "img" : kind, null);
  const failure = node("div", "Aperçu indisponible. Vous pouvez télécharger le fichier.", "mediaError");
  failure.hidden = true;
  const frame = kind === "image" ? node("button", null, "openImage") : media;
  media.onerror = () => {
    frame.hidden = true;
    failure.hidden = false;
  };
  if (kind === "image") {
    media.alt = title;
    media.loading = "lazy";
    media.decoding = "async";
    frame.type = "button";
    frame.setAttribute("aria-label", "Agrandir " + title);
    frame.onclick = () => enlarge(src, title);
    frame.append(media, icon("expand"));
    media.src = src;
  } else {
    media.setAttribute("aria-label", "Lire " + title);
    media.controls = true;
    media.preload = "metadata";
    media.onplay = () => pausePlayers(document, media);
    if (kind === "video") media.playsInline = true;
    if (lazyPlayers) {
      media.dataset.src = src;
      lazyPlayers.observe(media);
    } else media.src = src;
  }
  card.append(frame, failure, link);
  return card;
}

function questionFile(file) {
  const part = { ...file, id: file.fileId, name: file.name || file.label };
  const link = node("a", null, "questionDownload");
  link.href = scoped("files/" + file.fileId);
  link.download = file.name || "";
  link.append(icon("paper"), node("span", file.name || "Fichier #" + file.fileId), icon("download"));
  link.title = "Télécharger " + file.label;
  link.setAttribute("aria-label", link.title);
  return attachment(part, link);
}

function referenceGallery(files) {
  const box = node("div", null, "referenceGallery");
  box.append(node("strong", files.length === 1 ? "1 image de référence" : files.length + " images de référence"));
  const grid = node("div", null, "referenceGrid");
  for (const { fileId, label, name, reference } of files) {
    const button = node("button");
    button.type = "button";
    button.title = "Image " + reference + " · " + label + " (#" + fileId + ")";
    button.setAttribute("aria-label", "Ouvrir " + button.title);
    const img = node("img");
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.onerror = () => img.replaceWith(icon("document"));
    img.src = scoped("media/" + fileId);
    button.append(img, node("b", reference), node("span", label));
    button.onclick = () => previewFile({
      id: fileId, label: button.title, name, href: scoped("files/" + fileId),
    });
    grid.append(button);
  }
  box.append(grid);
  return box;
}

function questionGallery(files) {
  if (files[0]?.reference) return referenceGallery(files);
  const group = node("div", null, "questionGallery");
  for (const file of files) {
    const card = node("div", null, "questionCard");
    card.append(node("strong", file.label), questionFile(file));
    group.append(card);
  }
  return group;
}

function clearQuestions() {
  for (const row of [...$("questionList").children]) discardRow(row);
}

function discardRow(row) {
  pausePlayers(row);
  for (const player of row.querySelectorAll("video,audio")) lazyPlayers?.unobserve(player);
  row.remove();
}

// Les liens ne chargent le média qu’à l’ouverture, même dans un long historique.
const previewDialog = $("linkedPreview");
const previewContent = $("previewContent");
function clearPreview() {
  for (const media of previewContent.querySelectorAll("video,audio,img")) {
    media.onerror = media.onload = media.onloadedmetadata = null;
    media.removeAttribute("src");
    if (media.load) media.load();
  }
  previewContent.replaceChildren();
  $("previewDownload").removeAttribute("href");
  $("previewLabel").textContent = $("previewName").textContent = $("previewStatus").textContent = "";
}
previewDialog.onclose = clearPreview;

async function previewFile({ label, path, id, name, href, source }) {
  pausePlayers(document);
  const status = $("previewStatus");
  const frame = node("div", null, "previewFrame");
  previewContent.replaceChildren(frame);
  $("previewLabel").textContent = label;
  $("previewDownload").href = href;
  status.textContent = "Chargement…";
  previewDialog.showModal();
  const active = () => previewDialog.open && frame.isConnected;
  const fallback = () => {
    if (!active()) return;
    frame.replaceChildren(icon("document"));
    status.textContent = "Aperçu indisponible. Essayez le téléchargement.";
  };
  try {
    if (!name) name = (await request("files/" + id + "?metadata=1")).name;
    if (!active()) return;
    $("previewName").textContent = name === label ? "" : name;
    const type = previewType(name);
    if (!type) return fallback();
    const kind = type.split("/")[0];
    const media = node(kind === "image" ? "img" : kind, null);
    const ready = () => {
      if (active()) status.textContent = name.split(".").at(-1).toUpperCase();
    };
    media.onerror = fallback;
    if (kind === "image") {
      media.alt = label;
      media.onload = ready;
    } else {
      media.setAttribute("aria-label", label);
      media.controls = true;
      media.preload = "metadata";
      media.playsInline = true;
      media.onloadedmetadata = ready;
    }
    if (kind === "audio") frame.append(icon("audio"));
    frame.append(media);
    media.src = scoped(path ? "storage?preview=1&path=" + encodeURIComponent(path) + (source ? "&source="+source : "") : "media/" + id);
  } catch {
    fallback();
  }
}

function markedText(tag, text, cls) {
  const block = node(tag, null, cls);
  let start = 0;
  const parts = [...mentionsIn(text), ...fileLinks(text)].sort((a, b) => a.index - b.index);
  for (const { index, value, role, kind, target, label } of parts) {
    block.append(text.slice(start, index));
    if (role) block.append(node("span", value, "mention " + role));
    else if (!target || !label.trim() || (kind === "file" && !/^[1-9]\d*$/.test(target))) {
      block.append(value);
    } else {
      const file = kind === "file";
      const link = node("a", label, "inlineFile");
      link.href = scoped(file ? "files/" + target : "storage?path=" + encodeURIComponent(target));
      link.download = "";
      const name = file ? items.find((item) => item.id === +target)?.name : target.split("/").at(-1);
      const family = previewType(name)?.split("/")[0];
      const preview = family || (file && !name);
      link.title = (preview ? "Prévisualiser " : "Télécharger ") + (name || "le fichier #" + target);
      link.setAttribute("aria-label", label + " · " + link.title);
      link.append(icon(preview ? family || "eye" : "download"));
      if (preview) {
        link.setAttribute("aria-haspopup", "dialog");
        link.onclick = (event) => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          previewFile({ label, name, path: file ? null : target, id: file ? target : null, href: link.href });
        };
      }
      block.append(link);
    }
    start = index + value.length;
  }
  block.append(text.slice(start));
  return block;
}

function displayText(item) {
  return item.agent === "system" ? item.text.replace(/^L’utilisateur a /, "Vous avez ") : item.text;
}

function activityLine(item) {
  const row = node("div", null, "activityLine " + item.notice);
  const moment = new Date(item.time);
  const time = node("time", moment.toLocaleTimeString("fr-FR", { timeStyle: "short" }));
  time.dateTime = moment.toISOString();
  time.title = date(item.time);
  row.append(
    icon(item.notice === "review" ? "eye" : item.notice),
    node("span", displayText(item)),
    time,
  );
  return row;
}

function entry(parts) {
  const [item] = parts;
  if (item.agent === "system") return activityLine(item);
  const row = node("div", null, "item");
  const content = node("div", null, "content");
  const meta = node("div", null, "meta");
  const time = new Date(item.time).toLocaleTimeString("fr-FR");
  meta.append(node("strong", names[item.agent]), node("time", time));
  content.append(meta);
  if (item.imported) meta.append(node("span", "Historique", "imported"));
  if (item.mentioned) {
    row.classList.add("forMe");
    meta.append(node("span", "Pour vous", "mention admin"));
  }
  row.append(avatar(item.agent), content);
  thread.decorate(row, content, meta, item);
  if (item.text) content.append(markedText("div", item.questionText ?? item.text, "message"));
  if (item.attachments?.length) content.append(questionGallery(item.attachments));
  if (item.questionFiles?.length) content.append(questionGallery(item.questionFiles));
  for (const part of parts) {
    if (!part.name) continue;
    const link = node("a", null);
    link.href = scoped("files/" + part.id);
    link.download = part.name;
    link.title = part.path || part.name;
    link.append(
      icon("paper"),
      node("span", part.name),
      node("small", (part.path ? (project.storage==="both"?"Projet · ":project.storage==="github"?"GitHub · ":"B2 · ") : "") + Math.ceil(part.size / 1024) + " Kio"),
      icon("download"),
    );
    link.setAttribute("aria-label", "Télécharger " + part.name);
    content.append(attachment(part, link));
  }
  thread.badges(row, item);
  return row;
}

// Le curseur de lecture est confirmé par l’agent. La récupération automatique
// est indiquée séparément et n’acquitte jamais une demande de production.
function showReads(row, parts) {
  const item = parts[0];
  if (tab !== "chat" || item.agent === "system") return;
  const last = parts.at(-1).id;
  const target = item.mentions.filter((role) => role !== "admin" && role !== item.agent);
  // Une seule icône par IA. Après sa première confirmation, l’avatar
  // reste au dernier message lu, même si sa veille en récupère d’autres.
  const marker = reads.filter((r) => r.seen >= item.id && r.seen <= last);
  const fetched = reads.filter((r) => !r.seen && r.received >= item.id && r.received <= last);
  const status = (role) => {
    const position = reads.find((r) => r.role === role);
    if (position?.seen >= item.id) return "Lu";
    if (position?.received >= item.id) return "Reçu";
    return "Lecture non confirmée";
  };
  const key = JSON.stringify([
    target.map(status),
    marker.map((r) => r.role),
    fetched.map((r) => r.role),
  ]);
  if (row.dataset.reads === key) return;
  row.dataset.reads = key;
  row.querySelector(".receipts")?.remove();
  if (!target.length && !marker.length && !fetched.length) return;
  const footer = node("div", null, "receipts");
  for (const [group, label] of [
    [marker, "Lu"],
    [fetched, "Reçu"],
  ]) {
    if (!group.length) continue;
    const line = node("span", null, "receiptGroup");
    const readers = group.map((r) => names[r.role]).join(", ");
    line.title = label + " par " + readers;
    line.setAttribute("aria-label", line.title);
    for (const { role } of group) line.append(avatar(role));
    line.append(node("span", label));
    footer.append(line);
  }
  for (const role of target) {
    if (marker.some((r) => r.role === role) || fetched.some((r) => r.role === role)) continue;
    const label = status(role);
    footer.append(node("span", names[role] + " · " + label, label === "Lu" ? "read" : ""));
  }
  row.querySelector(".content").append(footer);
}

function end() {
  $("scroll").scrollTop = $("scroll").scrollHeight;
}
function render(bottom = false) {
  const q = $("search").value.trim().toLowerCase();
  const who = $("who").value;
  const groups = new Map();
  for (const item of items) {
    if (who === "mentioned" ? !item.mentioned : who && who !== item.agent) continue;
    const key = item.batch ?? item.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  $("who").querySelector('[value="C"]').hidden =
    !project?.twinEnabled && !items.some((i) => i.agent === "C");
  const filtered = [...groups.values()].filter(
    (parts) =>
      !q ||
      parts.some((i) =>
        [
          i.name,
          displayText(i),
          i.path,
          "#" + i.id,
          i.reply?.text,
          ...(i.attachments ?? []).map((f) => f.label),
        ].some((s) => s?.toLowerCase().includes(q)),
      ),
  );
  // Réutiliser les lignes encore présentes. Détacher une vidéo du DOM coupe sa lecture.
  const list = $("list");
  const existing = new Map([...list.children].map((row) => [row.dataset.key, row]));
  const rows = [];
  function keep(key, create) {
    const row = existing.get(key) ?? create();
    existing.delete(key);
    row.dataset.key = key;
    rows.push(row);
  }
  let day = "";
  for (const parts of filtered) {
    const [item] = parts;
    const stamp = new Date(item.time).toLocaleDateString("fr-FR", {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    if (day !== stamp) {
      day = stamp;
      keep("day-" + stamp, () => node("div", stamp[0].toUpperCase() + stamp.slice(1), "day"));
    }
    keep(tab + "-" + parts.map((p) => p.id).join("-"), () => entry(parts));
    showReads(rows.at(-1), parts);
  }
  for (const removed of existing.values()) discardRow(removed);
  let cursor = list.firstElementChild;
  for (const row of rows) {
    if (row !== cursor) list.insertBefore(row, cursor);
    cursor = row.nextElementSibling;
  }
  const unit = who === "system" ? " événement" : " échange";
  $("result").textContent = filtered.length + unit + (filtered.length > 1 ? "s" : "");
  $("older").hidden = !previous;
  $("empty").hidden = !!filtered.length;
  const setup = !items.length && agents.some((a) => a.id !== "C" && !a.created);
  $("emptyIcon").setAttribute("href", "#" + tab);
  $("configure").hidden = !setup;
  $("emptyTitle").textContent = q || who ? "Aucun résultat" : "En attente du premier échange";
  $("hint").textContent = setup
    ? "Connectez Cerveau et Muse avec leurs tokens. Twin est facultatif."
    : previous
      ? "Chargez les échanges précédents pour remonter plus loin."
      : q || who
        ? "Essayez un autre filtre."
        : "Les nouveaux envois apparaîtront automatiquement ici.";
  if (bottom) end();
}

function previewPrompt(id, token = null) {
  const title = "Prompt de " + names[id] + (token ? " avec token" : "");
  $("promptTitle").textContent = title;
  const toggle = $("toggleGuide");
  toggle.hidden = !!token;
  toggle.disabled = false;
  toggle.textContent = "Guide des outils";
  $("copyPrompt").hidden = false;
  toggle.onclick = async function switchView() {
    const guide = !$("copyPrompt").hidden;
    toggle.disabled = true;
    $("copyFeedback").textContent = "";
    try {
      const text = guide
        ? (await request("guide?role=" + id)).guide
        : agentPrompt(id, location.origin, project);
      if (toggle.onclick !== switchView || !$("promptDialog").open) return;
      $("promptTitle").textContent = guide ? "Guide de " + names[id] : title;
      $("promptText").value = text;
      $("promptText").scrollTop = 0;
      $("copyPrompt").hidden = guide;
      toggle.textContent = guide ? "Retour au prompt" : "Guide des outils";
    } catch (error) {
      if (toggle.onclick === switchView) $("copyFeedback").textContent = error.message;
    } finally {
      if (toggle.onclick === switchView) toggle.disabled = false;
    }
  };
  $("copyPrompt").textContent = token ? "Copier le prompt avec token" : "Copier le prompt";
  $("copyFeedback").textContent = "";
  $("promptText").value = agentPrompt(id, location.origin, project, token);
  $("copyPrompt").onclick = () => copyInstructions(id, token);
  $("promptDialog").dataset.private = String(!!token);
  $("promptDialog").showModal();
  $("promptText").scrollTop = 0;
}

async function copyForRestart(id, feedback) {
  const version = epoch;
  try {
    const { token } = await request("tokens/" + id);
    if (version === epoch && !document.hidden && $("projectSheet").open)
      await copyInstructions(id, token, feedback);
  } catch (e) {
    if (version === epoch) $(feedback).textContent = e.message + " Vérifiez Accès API.";
  }
}
$("restartPrompt").onclick = () => copyForRestart("A", "restartFeedback");
$("restartTwin").onclick = () => copyForRestart("C", "twinFeedback");
$("restartMuse").onclick = () => copyForRestart("B", "museFeedback");
async function copyInstructions(id, token = null, feedback = "restartFeedback") {
  const version = epoch;
  const dialog = $("promptDialog");
  const inDialog = dialog.open;
  try {
    await navigator.clipboard.writeText(agentPrompt(id, location.origin, project, token));
    if (version !== epoch) return;
    const message = "Prompt de " + names[id] + (token ? " copié avec token." : " copié.");
    if (inDialog) $("copyFeedback").textContent = message;
    else if ($("projectSheet").open) $(feedback).textContent = message;
    else notify({ message });
  } catch {
    if (version !== epoch || (inDialog && !dialog.open)) return;
    if (!dialog.open) previewPrompt(id, token);
    $("promptText").focus();
    $("promptText").select();
    $("copyFeedback").textContent = "Texte sélectionné. Utilisez Copier ou Ctrl/Cmd + C.";
  }
}

for (const id of ["A", "B", "C"]) {
  const group = node("div", null, "promptGroup");
  const copy = node("button", null, "copyAgent");
  copy.append(avatar(id), node("span", "Copier le prompt de " + names[id]), icon("duplicate"));
  copy.onclick = () => copyInstructions(id);
  const preview = node("button", null, "showPrompt");
  preview.title = "Voir le prompt de " + names[id];
  preview.setAttribute("aria-label", preview.title);
  preview.append(icon("eye"));
  preview.onclick = () => previewPrompt(id);
  group.append(copy, preview);
  $("prompts").append(group);
}
$("closePrompt").onclick = () => $("promptDialog").close();
$("promptDialog").onclose = () => {
  $("toggleGuide").onclick = null;
  $("copyPrompt").onclick = null;
  $("promptText").value = "";
  $("copyFeedback").textContent = "";
};

// Les tokens ne transitent jamais dans le flux de synchronisation.
function clearTokens() {
  $("cards").replaceChildren();
  $("secret").close();
  $("token").value = "";
  if ($("promptDialog").open && $("promptDialog").dataset.private === "true") {
    $("promptDialog").close();
    $("promptText").value = "";
    $("copyPrompt").onclick = null;
  }
}

async function tokenPanel(id, panel) {
  panel.textContent = "Chargement du token…";
  try {
    const { token } = await request("tokens/" + id);
    if (!panel.isConnected) return;
    const value = node("code", token);
    value.setAttribute("aria-label", "Token de " + names[id]);
    const actions = node("div", null, "actions");
    const copy = node("button", "Copier le token", "secondary");
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(token);
        notify({ message: "Token de " + names[id] + " copié." });
      } catch {
        window.getSelection().selectAllChildren(value);
        notify({ message: "Token sélectionné. Utilisez Copier ou Ctrl/Cmd + C." });
      }
    };
    const full = node("button", "Copier le prompt avec token", "primary");
    full.setAttribute("aria-label", "Copier le prompt avec token de " + names[id]);
    full.append(icon("duplicate"));
    full.onclick = () => copyInstructions(id, token);
    actions.append(full, copy);
    panel.replaceChildren(value, actions);
  } catch (e) {
    if (!panel.isConnected) return;
    const retry = node("button", "Réessayer", "secondary");
    retry.onclick = () => tokenPanel(id, panel);
    panel.replaceChildren(node("span", e.message), retry);
  }
}

function cards() {
  $("agents").replaceChildren(
    ...agents
      .filter((a) => a.id !== "C" || a.created)
      .map(({ id, created }) => {
        const row = node("div", null, "identity");
        const lane = $({ A: "brainSummary", B: "museSummary", C: "twinSummary" }[id]).parentElement;
        if (!lane.querySelector(".avatar")) lane.append(avatar(id), node("small", null));
        lane.querySelector("small").textContent = created ? "Token actif" : "Sans token";
        row.append(
          avatar(id),
          node("strong", names[id]),
          node("span", created ? "Token actif" : "Sans token"),
        );
        return row;
      }),
  );
  if (tab !== "key" || document.hidden) return clearTokens();
  $("cards").replaceChildren(
    ...agents.map(({ id, created, saved }) => {
      const card = node("article", null);
      const head = node("div", null, "agent");

      const actions = node("div", null, "actions");
      const create = node(
        "button",
        created ? "Renouveler" : id === "C" ? "Activer Twin" : "Créer le token",
        created ? "secondary" : "primary",
      );
      create.onclick = () => change(id, "POST", created);
      actions.append(create);
      if (created) {
        const revoke = node("button", "Révoquer", "danger");
        revoke.onclick = () => change(id, "DELETE", created);
        actions.append(revoke);
      }
      const detail = node("div", null);
      detail.append(
        node("strong", names[id]),
        node(
          "p",
          created
            ? "Créé le " + date(created)
            : id === "C"
              ? "Facultatif · Son et musique"
              : "Aucun token actif",
        ),
      );
      head.replaceChildren(avatar(id), detail);
      card.append(head, actions);
      if (id === "C")
        card.append(
          node(
            "p",
            "Voix, bruitages, chansons et instrumentaux avec ElevenLabs. Images avec GPT Image 2.5 Sunburst et vidéos avec Gemini Omni 1.2 Flash. Copiez le prompt avec token dans une session Twin disposant de ces outils.",
            "twinNote",
          ),
        );
      if (created) {
        const panel = node("div", null, "tokenPanel");
        card.append(panel);
        if (saved) tokenPanel(id, panel);
        else
          panel.textContent =
            "Ancien token actif. Il apparaîtra à la prochaine requête de l’agent. " +
            "Si vous l’avez perdu, renouvelez-le.";
      }

      return card;
    }),
  );
}

async function change(id, method, created) {
  if (
    created &&
    !confirm(
      "Le token actuel de " +
        names[id] +
        " cessera de fonctionner sur le Worker." +
        (id === "C" && method === "DELETE"
          ? " Twin sera désactivé. Les demandes en cours resteront à reprendre ou à annuler."
          : "") +
        (id === "A" && project.storage==="b2"
          ? " Une session B2 déjà délivrée peut rester valide jusqu’à 24 h."
          : "") +
        " Continuer ?",
    )
  )
    return;
  const version = epoch;
  document.querySelectorAll("#cards button").forEach((b) => (b.disabled = true));
  try {
    const { token, created: issued } = await request("tokens/" + id, method);
    if (version !== epoch) return;
    if (token && tab === "key" && !document.hidden) {
      $("tokenTitle").textContent = "Token de " + names[id];
      $("token").value = token;
      $("copy").textContent = "Copier le token";
      $("secret").showModal();
    }
    Object.assign(
      agents.find((a) => a.id === id),
      { created: issued ?? null, saved: !!token },
    );
    if (id === "C") await sync();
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
  const revision = moveRevision;
  let delay = 4000;
  try {
    const first = $("dash").hidden;
    const result = await request(
      "events" + (items.length ? "?after=" + items.at(-1).id + thread.query() : ""),
    );
    if (version !== epoch) return;
    if (moveRevision !== revision) {
      delay = 100;
      return;
    }
    const readsChanged = JSON.stringify(reads) !== JSON.stringify(result.reads);
    reads = result.reads;
    updateProjects(result);
    if ($("projectSheet").open && project.move && (!project.move.paused || project.move.busy)) delay = 1200;
    activity.update(result);
    updateSummary(result.inbox);
    const dirty = JSON.stringify(result.agents) !== JSON.stringify(agents);
    agents = result.agents;
    if (dirty && !first) {
      clearTokens();
      cards();
    }
    if (!items.length) previous = result.more;
    else if (result.more) delay = 100;
    items.push(...result.items);
    thread.update(result);
    if (result.reactionUpdates?.length === 100) delay = 100;
    if (result.items.some((item) => item.name)) explorer.changed();
    $("auth").hidden = true;
    $("dash").hidden = false;
    status(true);
    if (first) {
      show(location.hash === "#key" ? "key" : "chat");
      if (
        !project.objective &&
        !items.length &&
        agents.every((a) => !a.created) &&
        result.projects.length === 1
      )
        edit(true);
    } else if ((dirty || readsChanged || result.items.length) && !$("history").hidden) {
      const box = $("scroll");
      const playing = [...box.querySelectorAll("video,audio")].some((player) => !player.paused);
      render(!playing && box.scrollHeight - box.clientHeight - box.scrollTop < 65);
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
  if (document.hidden) clearTokens();
  else if (!$("dash").hidden) {
    sync();
    if (tab === "key") cards();
  }
});
function updateSummary(data) {
  if (inbox && inbox.revision > data.revision) return;
  const prev = inbox;
  inbox = data;
  if (!$("mode").disabled) $("mode").value = data.mode;
  $("presence").dataset.mode = data.mode;
  $("modeNote").textContent = data.available
    ? "Les agents peuvent vous poser des questions. Changez votre statut en haut de page pour les suspendre."
    : "Les nouvelles questions sont bloquées. Les IA peuvent toujours échanger des messages et des fichiers.";
  $("count").textContent = data.pending;
  $("presence").title = data.available
    ? "Les IA peuvent vous poser des questions."
    : "Les demandes sont suspendues.";

  $("mobileNote").hidden = data.available;
  $("count").hidden = !data.pending;
  document.title = (data.pending ? "(" + data.pending + ") " : "") + "Échange IA";
  $("pendingText").replaceChildren(
    data.next
      ? markedText("span", names[data.next.agent] + " · " + data.next.text)
      : "Aucune question à traiter.",
  );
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
    node("strong", names[q.agent]),
    node("time", date(q.time)),
    node("span", "#" + q.id, "number"),
  );
  meta.append(
    node("small", q.shared ? "Visible par les IA de la conversation" : "Ancienne question privée"),
  );
  const text = markedText("h2", q.text);
  text.id = "heading-" + q.id;
  article.append(meta, text);
  const form = node("form", null);
  form.setAttribute("aria-labelledby", text.id);
  if (q.attachments?.length) article.append(questionGallery(q.attachments));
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
      if (q.kind === "files") {
        option.append(questionFile(opt));
      } else if (opt.fileId) {
        const src = scoped("images/" + opt.fileId);
        const img = node("img", null);
        img.alt = opt.label;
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
        zoom.onclick = () => enlarge(src, opt.label);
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
    if (q.answer.text) answer.append(markedText("p", q.answer.text));
    if (q.answer.attachments?.length) answer.append(questionGallery(q.answer.attachments));
    form.append(answer);
  } else {
    const field = node("textarea", null);
    field.maxLength = 4000;
    field.rows = 3;
    field.name = "text";
    field.value = draft?.text ?? "";
    const parts = draft?.parts ?? [];
    const saveDraft = () =>
      drafts.set(q.id, {
        text: field.value,
        selected: Number(new FormData(form).get("selected")),
        parts,
      });
    form.oninput = saveDraft;
    field.required = q.kind === "text" && !parts.length;
    field.placeholder = field.required ? "Votre réponse…" : "Commentaire facultatif…";
    field.setAttribute("aria-label", field.placeholder);
    const submit = node(
      "button",
      q.shared ? "Publier ma réponse" : "Envoyer à " + names[q.agent],
      "primary",
    );
    submit.append(icon("arrow"));
    const progress = node("small", "", "answerProgress");
    const documents = node("div", null, "answerFiles");
    if (q.shared) {
      const editor = node("div", null, "replyEditor");
      const menu = node("div", null, "mentionMenu");
      menu.id = "reply-mentions-" + q.id;
      attachMentions(field, menu, node, () => project);
      editor.append(menu, field);
      const input = node("input", null);
      input.type = "file";
      input.multiple = true;
      input.hidden = true;
      const attach = node("button", "Joindre", "secondary");
      attach.prepend(icon("clip"));
      attach.type = "button";
      attach.onclick = () => input.click();
      function listFiles() {
        field.required = q.kind === "text" && !parts.length;
        documents.replaceChildren(
          ...parts.flatMap((part, index) => {
            const remove = node("button", part.name);
            remove.type = "button";
            remove.title = "Retirer " + part.name;
            remove.append(icon("cancel"));
            remove.onclick = () => {
              parts.splice(index, 1);
              saveDraft();
              listFiles();
            };
            const picker = composer.destinationPicker(part);
            return picker ? [remove, picker] : [remove];
          }),
        );
      }
      input.onchange = () => {
        try {
          const files = Array.from(input.files);
          if (parts.length + files.length > 5) throw Error("Cinq documents maximum.");
          files.forEach(composer.validateAttachment);
          parts.push(...files.map((file) => ({ file, size: file.size, name: file.name })));
          saveDraft();
          listFiles();
        } catch (error) {
          notify(error);
        }
        input.value = "";
      };
      listFiles();
      const actions = node("div", null, "answerActions");
      actions.append(attach, submit);
      form.append(editor, documents, input, actions, progress);
    } else form.append(field, submit);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const version = epoch;
      submit.disabled = true;
      try {
        if (!(await githubAccess("message")) || version !== epoch) return;
        const data = { text: field.value.trim() };
        if (q.options.length) data.selected = Number(new FormData(form).get("selected"));
        let body = data;
        if (parts.length) {
          body = new FormData(form);
          body.set("text", data.text);
          for (const control of form.elements) control.disabled = true;
          await composer.prepareFiles(parts, body, progress);
          if (version !== epoch) return;
          progress.textContent = "Envoi…";
        }
        await request("questions/" + q.id + "/answer", "POST", body);
        if (version !== epoch) return;
        notify(new Error("Réponse envoyée à " + names[q.agent] + "."));
        loadedRevision = -1;
        drafts.delete(q.id);
        discardRow(article);
        await loadQuestions();
        await sync();
      } catch (e) {
        notify(e);
      } finally {
        progress.textContent = "";
        for (const control of form.elements) control.disabled = false;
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
        if (!data.items.some((q) => q.id === +row.dataset.id)) discardRow(row);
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
    clearQuestions();
    $("questionScroll").scrollTop = 0;
    loadQuestions();
  };
$("moreQuestions").onclick = () => loadQuestions(true);
$("openInbox").onclick = () => {
  if (filter !== "pending") clearQuestions();
  filter = "pending";
  loadedRevision = -1;
  $("questionScroll").scrollTop = 0;
  show("ask");
};
$("dismiss").onclick = () => $("viewer").close();
$("viewer").onclose = () => $("large").removeAttribute("src");
sync();
