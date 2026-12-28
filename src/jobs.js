import { handles, recipients } from "./ui/mentions.js";
import { jobKinds, mediaFamily, previewType } from "./ui/formats.js";
// Les demandes et leurs changements d’état sont publiés dans le fil, dans la
// même transaction que la file. Le premier événement sert d’identifiant stable.
function reject(status, error) {
  throw Response.json({ error }, { status });
}
const active = "state IN ('queued','running')";
const select = `SELECT j.*, e.text AS request, prog.percent, prog.stage FROM jobs j
  LEFT JOIN job_progress prog ON prog.job=j.id JOIN events e
  ON e.id=j.id AND e.project=j.project WHERE j.project=?`;

export class Jobs {
  constructor(sql, project, role = "A") {
    this.role = role;
    this.sql = sql;
    this.project = project;
  }
  get query() {
    // Seuls le tableau de bord et Cerveau consultent toutes les productions.
    return (
      select +
      (this.role === "A" ? "" : this.role === "C" ? " AND j.assignee='C'" : " AND j.assignee='B'")
    );
  }
  twinEnabled() {
    return !!this.sql
      .exec("SELECT 1 FROM agents WHERE project=? AND substr(id,-1)='C'", this.project)
      .toArray().length;
  }
  static migrate(sql) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS job_progress(job INTEGER PRIMARY KEY, percent INTEGER, stage TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS muse_stops (project INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY, project INTEGER NOT NULL, ref TEXT NOT NULL, kind TEXT NOT NULL,
        state TEXT NOT NULL, updated INTEGER NOT NULL, file INTEGER, detail TEXT,
        UNIQUE(project,ref)
      );
      CREATE INDEX IF NOT EXISTS job_states ON jobs(project,state,updated);
    `);
    if (
      !sql
        .exec("PRAGMA table_info(jobs)")
        .toArray()
        .some((row) => row.name === "assignee")
    )
      sql.exec("ALTER TABLE jobs ADD COLUMN assignee TEXT NOT NULL DEFAULT 'B'");
  }
  stopped(role = this.role) {
    if (role === "C")
      return !!this.sql.exec("SELECT twinStopped FROM projects WHERE id=?", this.project).one()
        .twinStopped;
    return !!this.sql.exec("SELECT 1 FROM muse_stops WHERE project=?", this.project).toArray().length;
  }
  setStopped(stop) {
    if (typeof stop !== "boolean") reject(400, "Indiquez stop avec un booléen.");
    if (this.role === "C" && !this.twinEnabled()) reject(409, "Activez Twin dans Accès API.");
    if (this.stopped() === stop) return false;
    if (this.role === "C") {
      this.sql.exec(
        "UPDATE projects SET twinStopped=?,twin=CASE WHEN ? THEN twin ELSE NULL END WHERE id=?",
        +stop,
        +stop,
        this.project,
      );
      return true;
    }
    this.sql.exec(
      stop ? "INSERT OR IGNORE INTO muse_stops VALUES(?)" : "DELETE FROM muse_stops WHERE project=?",
      this.project,
    );
    if (!stop) this.sql.exec("UPDATE projects SET muse=NULL WHERE id=?", this.project);
    return true;
  }
  list() {
    // Au plus 24 demandes actives, puis les dernières livraisons.
    return this.sql
      .exec(
        this.query + " ORDER BY (" + active + ") DESC, updated DESC, j.id DESC LIMIT 34",
        this.project,
      )
      .toArray();
  }
  // Les demandes actives restent toutes disponibles dans list(). Les
  // productions closes ont leur propre pagination, sans limite d’historique.
  totals() {
    return this.sql
      .exec(
        `SELECT count(*) FILTER(WHERE state='done') AS done,
              count(*) FILTER(WHERE state IN ('failed','cancelled')) AS other
       FROM jobs WHERE project=?`,
        this.project,
      )
      .one();
  }
  history(before) {
    const cursor = before == null ? null : this.get(before);
    const items = this.sql
      .exec(
        this.query +
          " AND j.state NOT IN ('queued','running') AND (j.updated,j.id)<(?,?) ORDER BY j.updated DESC,j.id DESC LIMIT 11",
        this.project,
        cursor?.updated ?? Number.MAX_SAFE_INTEGER,
        cursor?.id ?? Number.MAX_SAFE_INTEGER,
      )
      .toArray();
    return { items: items.slice(0, 10), more: items.length > 10 };
  }
  get(id) {
    const [job] = this.sql.exec(this.query + " AND j.id=?", this.project, id);
    if (!job) reject(404, "Demande introuvable.");
    return job;
  }
  create(p, { ref, kind, brief, assignee }, publish) {
    if (
      typeof ref !== "string" ||
      !/^[a-zA-Z0-9_-]{1,60}$/.test(ref) ||
      typeof kind !== "string" ||
      !Object.hasOwn(jobKinds, kind) ||
      (assignee !== undefined && !["B", "C"].includes(assignee)) ||
      typeof brief !== "string" ||
      !brief.trim() ||
      brief.length > 4000
    )
      reject(400, "Vérifiez la référence, le type, l’agent et le brief (1 à 4 000 caractères).");
    const [old] = this.sql.exec(this.query + " AND ref=?", this.project, ref);
    const targets = recipients(brief).filter((role) => role === "B" || role === "C");
    if (targets.length > 1)
      reject(400, "Utilisez une référence par agent ou un message commun avec @muse @twin.");
    if (targets.length && assignee && targets[0] !== assignee)
      reject(400, "La mention et l’agent de production doivent correspondre.");
    assignee ??= targets[0];
    // Un nouvel essai garde le même destinataire si Twin a été activé entre-temps.
    assignee ??= old?.assignee ?? (mediaFamily(kind) === "audio" && this.twinEnabled() ? "C" : "B");
    const request =
      (assignee === "C" ? "[Twin · " : "[Muse · ") + ref + " · " + kind + "] " + brief.trim();
    const text = targets.length ? request : handles[assignee] + " " + request;
    if (old) {
      // Les commandes antérieures aux mentions n’ont pas de préfixe.
      if (old.request !== text && old.request !== request)
        reject(409, "Cette référence désigne déjà une autre demande.");
      return old;
    }
    if (assignee === "C" && (!this.twinEnabled() || this.stopped("C")))
      reject(409, "Activez ou relancez Twin avant cette commande.");
    if (!p.objective || p.mode === "plan" || !["ready", "running"].includes(p.state))
      reject(409, "Le projet ne permet pas de lancer une génération.");
    if (
      this.sql.exec("SELECT count(*) AS n FROM jobs WHERE project=? AND " + active, this.project).one()
        .n >= 24
    )
      reject(429, "24 demandes actives. Suivez les livraisons avant de poursuivre.");
    const event = publish(text, (id) =>
      this.sql.exec(
        "INSERT INTO jobs(id,project,ref,kind,state,updated,assignee) VALUES(?,?,?,?,'queued',?,?)",
        id,
        this.project,
        ref,
        kind,
        Date.now(),
        assignee,
      ),
    );
    return this.get(event.id);
  }
  active() {
    // Chez Twin, traiter les demandes de son avant les nouveaux visuels.
    const order = this.role === "C" ? "(j.kind IN ('image','video')), j.id" : "j.id";
    return this.sql
      .exec(this.query + " AND j.state IN ('queued','running') ORDER BY " + order, this.project)
      .toArray();
  }
  progress(id, { percent = null, stage }) {
    const job = this.get(id);
    if (this.stopped() || job.state !== "running") reject(409, "Production inactive.");
    if (
      typeof stage !== "string" ||
      !stage.trim() ||
      stage.length > 240 ||
      (percent !== null && (!Number.isInteger(percent) || percent < 0 || percent > 99))
    )
      reject(400, "Précisez l’étape et, si connu, un pourcentage de 0 à 99.");
    // Un changement de progression ne crée aucun message dans le fil.
    this.sql.exec("INSERT OR REPLACE INTO job_progress VALUES(?,?,?)", id, percent, stage.trim());
    this.sql.exec("UPDATE jobs SET updated=? WHERE project=? AND id=?", Date.now(), this.project, id);
    return this.get(id);
  }
  update(p, agent, id, { state, file, detail }, publish) {
    const job = this.get(id);
    if (agent === "A" ? state !== "cancelled" : !["running", "done", "failed"].includes(state))
      reject(403, "Changement réservé à l’autre agent.");
    if (agent !== "A" && this.stopped()) reject(409, "Veille arrêtée.");
    if (state === "running" && (p.mode === "plan" || !["running", "ready"].includes(p.state)))
      reject(409, "La production est suspendue.");
    if (
      !["queued", "running"].includes(job.state) ||
      (state === "running" && job.state !== "queued") ||
      (state === "done" && job.state !== "running")
    )
      reject(409, "État déjà modifié. Relisez la demande avant toute génération.");
    if (detail != null && (typeof detail !== "string" || detail.length > 600))
      reject(400, "Détail limité à 600 caractères.");
    if (state === "done") {
      const [media] = this.sql.exec(
        "SELECT name FROM events WHERE project=? AND agent=? AND id=? AND id>? AND name IS NOT NULL",
        this.project,
        job.assignee,
        Number.isSafeInteger(file) ? file : -1,
        id,
      );
      if (!media || previewType(media.name)?.split("/")[0] !== mediaFamily(job.kind))
        reject(
          400,
          "Joignez l’identifiant du média correspondant envoyé par l’agent chargé de cette demande.",
        );
    } else file = null;
    const label = {
      running: "En production",
      done: "Livré · fichier #" + file,
      failed: "Échec",
      cancelled: "Annulé",
    }[state];
    publish("[" + job.ref + "] " + label + (detail ? " · " + detail : ""), () =>
      this.sql.exec(
        "UPDATE jobs SET state=?, file=?, detail=?, updated=? WHERE project=? AND id=?",
        state,
        file,
        detail || null,
        Date.now(),
        this.project,
        id,
      ),
    );
    return this.get(id);
  }
}
