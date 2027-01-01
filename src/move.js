import { repository, stop } from "./github-access.js";
import { connectGit, github, gitPath } from "./github.js";
import { connectB2, relativePath } from "./storage.js";

import { initializeTransfer, transferBatch, cleanBatch, observe, progress } from "./transfer.js";
export { estimateMove } from "./transfer.js";

export function moveStatus(sql, id, internal = false) {
  const [row] = sql.exec("SELECT state FROM git_moves WHERE project=?", id);
  if (!row) return null;
  const state = JSON.parse(row.state);
  return internal ? state : { ...progress(state), repo: state.repo,
    issue: state.issue, retryAt: state.retries ? state.nextAt : undefined };
}
// La pause doit pouvoir passer pendant un appel réseau qui détient le verrou de déplacement.
export function pauseMove(projects, id, data) {
  const { sql, moving } = projects;
  const state = moveStatus(sql, id, true);
  if (!state || (state.moveId ?? null) !== data.moveId)
    stop("Le déplacement a changé. Actualisez le projet.");
  if (data.action === "resume" && moving.has(id))
    stop("L’étape en cours se termine. Attendez la confirmation de la pause.");
  state.paused = data.action === "pause";
  delete state.lastStep;
  delete state.nextAt;
  delete state.retries;
  delete state.issue;
  if (!state.paused && (state.background || data.background === true)) {
    state.background = true;
    state.nextAt = Date.now() + 100;
  }
  sql.exec("UPDATE git_moves SET state=? WHERE project=?", JSON.stringify(state), id);
  return Response.json({ ...progress(state), repo: state.repo, busy: moving.has(id) });
}

function clear(sql, id) {
  const state = moveStatus(sql, id, true);
  if (state?.resume) sql.exec("UPDATE projects SET state='ready' WHERE id=? AND state='paused'", id);
  sql.exec("UPDATE github_grants SET executor=NULL,requestId=NULL,source=NULL WHERE project=?", id);
  sql.exec("DELETE FROM git_versions WHERE project=?", id);
  sql.exec("DELETE FROM git_moves WHERE project=?", id);
}
function verifyTree(snapshot, expected) {
  if (snapshot.files.size !== expected.length)
    stop("Le nombre de fichiers GitHub ne correspond pas à B2.");
  for (const entry of expected) {
    const f = snapshot.files.get(entry.path);
    if (!f || f.sha !== entry.sha || f.size !== entry.size || (f.oid ?? null) !== entry.oid)
      stop("Échec du contrôle GitHub pour " + entry.path);
  }
}

// Une page ou un lot borné par appel. La progression survit aux fermetures du navigateur.
export async function moveProject(projects, id, data, check, delegation = null) {
  const { sql, env, storage } = projects;
  const p = projects.get(id);
  let state = moveStatus(sql, id, true);
  if (data.moveId !== undefined && data.moveId !== (state?.moveId ?? null))
    stop("Ce déplacement a changé.");
  if (state?.paused && data.action === "next")
    return Response.json({ ...progress(state), error: "Déplacement en pause. Seul l’administrateur peut le reprendre." }, { status: 409 });
  const started = Date.now(), phase = state?.phase ?? "start";
  const paused = () => !!moveStatus(sql, id, true)?.paused;
  const checkpoint = () => {
    check();
    state.paused = paused();
    if (state.paused) delete state.nextAt;
    sql.exec(
      "INSERT OR REPLACE INTO git_moves(project,bucket,state) VALUES(?,?,?)",
      id, state.source, JSON.stringify(state),
    );
  };
  const save = () => {
    observe(state, phase, Date.now() - started);
    state.lastStep = Date.now();
    delete state.retries;
    delete state.issue;
    if (state.background) state.nextAt = state.lastStep + 100;
    checkpoint();
    return Response.json(progress(state), { status: 202 });
  };
  if (data.action === "cancel") {
    if (!state || state.phase === "clean") stop("Impossible d’annuler après le changement de stockage.");
    storage.transactionSync(() => {
      if (state.requestId) sql.exec("DELETE FROM github_grants WHERE project=?", id);
      clear(sql, id);
    });
    return Response.json({ cancelled: true });
  }
  if (data.action === "keep") {
    if (state?.phase !== "clean" || p.bucket !== "github:" + state.repo || data.folder !== p.folder)
      stop("Le projet doit déjà être sur GitHub.");
    return storage.transactionSync(() => {
      clear(sql, id);
      sql.exec("DELETE FROM b2_connections WHERE project=?", id);
      projects.notice(id, "folder", "Le projet utilise GitHub. Le nettoyage B2 a été arrêté à votre demande.");
      return Response.json({ phase: "done", kept: true });
    });
  }
  if (!state) {
    const destination = delegation?.repo ?? repository(env, sql);
    if (
      data.action !== "start" ||
      !p.bucket ||
      github(p.bucket) ||
      data.folder !== p.folder ||
      data.repo !== destination
    )
      stop("Confirmez le dossier B2 et le dépôt de destination.");
    if (p.state === "running" && !delegation) stop("Mettez le projet en pause avant le déplacement.");
    if (
      sql
        .exec("SELECT 1 FROM history_imports WHERE source=? AND expires>? LIMIT 1", id, Date.now())
        .toArray().length
    )
      stop("Terminez d’abord la copie du projet en cours.");
    state = {
      moveId: crypto.randomUUID(),
      phase: "list",
      background: data.background === true,
      executor: delegation?.executor,
      revision: delegation?.revision,
      source: p.bucket,
      alias: p.alias,
      repo: destination,
      requestId: delegation?.requestId,
      done: 0,
      total: 0,
    };
  } else if (data.action !== "next") stop("Reprenez le déplacement déjà en cours.");
  if (state.lastStep && started - state.lastStep < 5000)
    observe(state, "gap", started - state.lastStep);
  delete state.lastStep;
  initializeTransfer(sql, id, state);
  const source = await projects.connection({ ...p, bucket: state.source, alias: state.alias });
  const target = { folder: p.folder, bucket: "github:" + state.repo, sql };
  const [b2, git] = await Promise.all([connectB2(env, source, data.action === "start"), connectGit(env, target, check)]);
  observe(state, "setup", Date.now() - started);
  if (!b2.access.capabilities.includes("deleteFiles"))
    stop("La clé B2 doit disposer du droit deleteFiles pour ce déplacement.");
  const prefix = b2.prefix;
  check();
  if (data.action === "start") {
    if (await git.head(true)) stop("La branche GitHub de ce projet existe déjà.");
    if (projects.get(id).bucket !== p.bucket || projects.get(id).state !== p.state)
      stop("Le projet a changé.");
    check();
    state.bucketId = b2.access.bucketId;
    return storage.transactionSync(() => {
      if (delegation && p.state === "running") {
        state.resume = true;
        sql.exec("UPDATE projects SET state='paused',alert=NULL,reminded=NULL WHERE id=?", id);
        sql.exec("DELETE FROM brain_sessions WHERE project=?", id);
        projects.notice(id, "pause", "Transfert GitHub demandé par l’utilisateur. Production suspendue.");
      }
      return save();
    });
  }
  if (b2.access.bucketId !== state.bucketId) stop("Le bucket source a changé.");
  const changed = () => stop("Le contenu B2 a changé. Aucun fichier non vérifié ne sera supprimé.");
  if (state.phase === "list" || state.phase === "compare") {
    const listing = state.phase === "list";
    const page = await b2.call("list_file_versions", { prefix, maxFileCount: 1000, ...state.cursor });
    check();
    if (!Array.isArray(page.files) || page.nextFileName === undefined)
      stop("Inventaire des versions B2 incomplet.");
    return storage.transactionSync(() => {
      for (const f of page.files) {
        if (!f.fileName?.startsWith(prefix) || !f.fileId || !["upload", "hide"].includes(f.action))
          stop("Inventaire B2 invalide ou envoi non terminé.");
        const path = f.fileName.slice(prefix.length),
          marker = f.fileName.endsWith("/");
        if (marker && f.contentLength !== 0) stop("Un marqueur de dossier contient des données.");
        if (!marker) gitPath(relativePath(path));
        if (
          !Number.isSafeInteger(f.contentLength) ||
          f.contentLength < 0 ||
          f.contentLength > 2000000000
        )
          stop(
            "Impossible de déplacer « " + path + " » (2 Go maximum par fichier pour le déplacement).",
          );
        if (listing) {
          const current = state.previous !== path;
          state.previous = path;
          sql.exec(
            "INSERT INTO git_versions(project,seq,path,fileId,action,size,hash,edited,current) VALUES(?,?,?,?,?,?,?,?,?)",
            id,
            state.total++,
            path,
            f.fileId,
            f.action,
            f.contentLength,
            f.contentSha1 ?? null,
            f.uploadTimestamp ?? null,
            +current,
          );
        } else {
          const [old] = sql.exec(
            "SELECT * FROM git_versions WHERE project=? AND seq=?",
            id,
            state.done++,
          );
          if (
            !old ||
            old.fileId !== f.fileId ||
            old.path !== path ||
            old.action !== f.action ||
            old.size !== f.contentLength
          )
            changed();
        }
      }
      if (page.nextFileName !== null) {
        if (
          !page.nextFileName.startsWith(prefix) ||
          !page.nextFileId ||
          !page.files.length ||
          state.cursor?.startFileId === page.nextFileId
        )
          stop("Pagination B2 incomplète.");
        state.cursor = { startFileName: page.nextFileName, startFileId: page.nextFileId };
      } else {
        if (!listing && state.done !== state.total) changed();
        delete state.cursor;
        delete state.previous;
        state.phase = listing ? "transfer" : "publish";
        state.done = 0;
        initializeTransfer(sql, id, state);
      }
      return save();
    });
  }
  if (state.phase === "transfer") {
    await transferBatch({ projects, id, state, b2, git, check, checkpoint, paused });
    return save();
  }
  if (state.phase === "tree") {
    const files = sql
      .exec(
        "SELECT seq,path,sha,oid,size,current FROM git_versions WHERE project=? AND sha IS NOT NULL ORDER BY seq",
        id,
      )
      .toArray();
    const previous = files
      .filter((f) => !f.current)
      .map((f) => ({ ...f, path: "versions/" + f.seq + "/" + f.path }));
    const visible = files.filter((f) => f.current);
    const parent = previous.length ? await git.build(previous) : null;
    const commit = await git.build(visible, parent);
    const snapshot = await git.snapshot(commit);
    verifyTree(snapshot, visible);
    if (parent) {
      if (snapshot.parents?.[0]?.sha !== parent) stop("Historique GitHub incomplet.");
      verifyTree(await git.snapshot(parent), previous);
    }
    state.commit = commit;
    state.phase = "compare";
    state.done = 0;
    return save();
  }
  if (state.phase === "publish") {
    const beforePublish = moveStatus(sql, id, true);
    if (beforePublish.paused) return Response.json(progress(beforePublish), { status: 202 });
    await git.publish(state.commit);
    if ((await git.head()) !== state.commit) stop("La branche de destination a changé.");
    check();
    return storage.transactionSync(() => {
      if (projects.get(id).bucket !== state.source) changed();
      sql.exec("UPDATE projects SET bucket=?,alias=NULL WHERE id=?", target.bucket, id);
      sql.exec(
        "INSERT OR REPLACE INTO git_dates(project,path,edited) SELECT project,path,edited FROM git_versions WHERE project=? AND current=1 AND sha IS NOT NULL",
        id,
      );
      sql.exec("UPDATE file_sources SET source='github' WHERE event IN (SELECT id FROM events WHERE project=? AND path IS NOT NULL)",id);
      sql.exec("DELETE FROM locations WHERE project=?",id);
      sql.exec("DELETE FROM inventory_scan WHERE project=?",id);
      sql.exec("DELETE FROM inventory_state WHERE project=?",id);
      sql.exec("DELETE FROM bucket_access WHERE project=?",id);
      sql.exec("INSERT INTO locations SELECT project,'github',path FROM git_versions WHERE project=? AND current=1 AND sha IS NOT NULL",id);
      sql.exec("INSERT INTO inventory_state(project,source,ready) VALUES(?,'github',1)",id);
      state.phase = "clean";
      state.done = 0;
      return save();
    });
  }
  if (state.phase !== "clean" || p.bucket !== target.bucket) stop("État de transfert invalide.");
  // Supprimer les anciennes versions avant les versions visibles. Aucun DELETE par préfixe.
  const verifyHead = async () => {
    if ((await git.head()) !== state.commit) stop("La branche a changé. Suppression B2 suspendue.");
  };
  if (state.done < state.total) {
    const end = Math.min(state.total, state.done + cleanBatch);
    while (state.done < end && !paused()) {
      const before = Date.now();
      await verifyHead();
      const f = sql
        .exec("SELECT * FROM git_versions WHERE project=? AND seq=?", id, state.total - 1 - state.done)
        .one();
      const fileName = prefix + f.path;
      // La comparaison exhaustive a déjà validé ce couple nom + identifiant.
      // B2 ne peut retirer que cette version, même si une autre est arrivée depuis.
      check();
      if (paused()) return Response.json(progress(moveStatus(sql, id, true)), { status: 202 });
      await b2.deleteVersion(fileName, f.fileId);
      state.done++;
      observe(state, "delete", Date.now() - before);
      checkpoint();
    }
    return save();
  }
  await verifyHead();
  const last = await b2.call("list_file_versions", { prefix, maxFileCount: 1 });
  if (!Array.isArray(last.files) || last.files.length || last.nextFileName !== null) changed();
  check();
  return storage.transactionSync(() => {
    sql.exec("DELETE FROM b2_connections WHERE project=?", id);
    clear(sql, id);
    projects.notice(id, "folder", "Déplacement vers GitHub vérifié. Le dossier B2 est vide.");
    const result = progress({ ...state, phase: "done", paused: false, background: false });
    sql.exec("INSERT OR REPLACE INTO git_move_results(project,summary) VALUES(?,?)",
      id, JSON.stringify({ ...result, finished: Date.now() }));
    return Response.json(result);
  });
}
