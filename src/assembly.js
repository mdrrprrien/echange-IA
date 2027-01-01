import { currentGrant } from "./deploy.js";
import { branchName, connectGit } from "./github.js";
import { hybrid } from "./locations.js";
import { stop } from "./github-access.js";

// Le fil désigne le fichier. L’agent ne fournit aucun dépôt, chemin ou nom de branche.
export async function assemble(projects, id, agent, data, authenticate) {
  const { sql, locations } = projects;
  if (!Number.isSafeInteger(data.event)) stop("Numéro de pièce jointe requis.", 400);
  const [event] = sql.exec(
    `SELECT path,size,source FROM events LEFT JOIN file_sources ON events.id=file_sources.event
    WHERE events.project=? AND events.id=? AND events.agent='admin'`,
    id,
    data.event,
  );
  if (!event?.path) stop("Pièce jointe introuvable.", 404);
  const { path, size } = event;
  const grant = currentGrant(sql, id);
  const p = projects.get(id);
  const current = () =>
    sql.exec("SELECT * FROM assembly_claims WHERE project=? AND path=?", id, path).toArray()[0];
  const check = () => {
    authenticate();
    const now = projects.get(id);
    const mixed = hybrid(sql, id);
    if (
      !grant ||
      grant.revision !== currentGrant(sql, id)?.revision ||
      !["ready", "running"].includes(now.state) ||
      now.mode === "plan" ||
      projects.movingProject(id) ||
      locations.sorting.has(id) ||
      mixed?.request ||
      locations.source(now, event.source ?? mixed?.origin, path) !== "github" ||
      (mixed?.repo ?? now.bucket.slice(7)).toLowerCase() !== grant.repo.toLowerCase()
    )
      stop("Regroupement indisponible pour ce projet.", 403);
    if (data.lease && (current()?.lease !== data.lease || current().expires <= Date.now()))
      stop("Réservation expirée.");
  };
  check();
  const claim = current();
  if (data.action === "claim") {
    if (claim && claim.expires > Date.now()) return { status: "busy", agent: claim.agent };
    const git = await connectGit(projects.env, locations.config(p, "github"), check);
    const file = (await git.snapshot(await git.head())).files.get(path);
    check();
    if (!file?.parts) {
      sql.exec("DELETE FROM split_files WHERE project=? AND path=?", id, path);
      return { status: "single" };
    }
    if (file.size !== size) stop("La pièce jointe a changé.");
    const other = current();
    if (other && other.expires > Date.now()) return { status: "busy", agent: other.agent };
    const lease = crypto.randomUUID();
    sql.exec(
      "INSERT OR REPLACE INTO assembly_claims VALUES(?,?,?,?,?)",
      id,
      path,
      agent,
      lease,
      Date.now() + 30 * 60000,
    );
    return {
      status: "claimed",
      lease,
      size,
      folder: p.folder,
      branch: branchName(p.folder),
      repo: grant.repo,
    };
  }
  if (!data.lease || claim?.agent !== agent || claim.lease !== data.lease)
    stop("Réservation requise.", 403);
  const release = () =>
    sql.exec("DELETE FROM assembly_claims WHERE project=? AND path=? AND lease=?", id, path, data.lease);
  if (data.action === "release") {
    release();
    return { status: "released" };
  }
  if (data.action !== "finish" || typeof data.oid !== "string" || !/^[a-f0-9]{64}$/.test(data.oid))
    stop("Empreinte invalide.", 400);
  if (projects.writers.has(id)) stop("Écriture en cours. Réessayez.");
  projects.writers.set(id, 1);
  try {
    const git = await connectGit(projects.env, locations.config(p, "github"), check);
    const commit = await git.consolidate(path, size, data.oid);
    sql.exec("DELETE FROM split_files WHERE project=? AND path=?", id, path);
    sql.exec("INSERT OR REPLACE INTO git_dates VALUES(?,?,?)", id, path, Date.now());
    locations.mark(id, "github", path, { size, edited: Date.now() });
    return { status: "assembled", commit };
  } finally {
    release();
    const n = projects.writers.get(id) - 1;
    if (n) projects.writers.set(id, n);
    else projects.writers.delete(id);
  }
}
