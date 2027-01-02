import { Locations, migrateLocations, hybrid, destination } from "./locations.js";
import { migrateDeploy, currentGrant, keyRevision } from "./deploy.js";
import { defaultRepository, repository } from "./github-access.js";
import { branchName, connectGit, github } from "./github.js";
import { moveStatus, moveProject } from "./move.js";
import { copyHistory, planHistory } from "./history.js";
import { watchInterval } from "./watch.js";
import { Jobs } from "./jobs.js";
import { fileLinks, forReader } from "./ui/mentions.js";
import {
  connectB2,
  copyObject,
  endpointUrl,
  loadCredentials,
  relativePath,
  remote,
  saveCredentials,
} from "./storage.js";

export function reject(status, error) {
  throw Response.json({ error }, { status });
}
const json = (value, status = 200) => Response.json(value, { status });
export const idle = 10 * 60 * 1000;
// Une seule échéance par déplacement, effacée en pause. Les transferts de
// l’ancien dashboard restent manuels jusqu’à leur reprise explicite.
const moveDeadline = "json_extract(state, '$.nextAt')";
const contactTimeout = 3 * 60 * 1000;
const watchGrace = 90 * 1000; // Marge après le passage annoncé, y compris en veille lente.

// La date de l’incident identifie la dernière activité. La déconnexion
// commence au seuil d’alerte, décalé si une production a suspendu le délai.
function disconnectedSince(p, work) {
  if (p.state !== "running" || p.alert === null) return null;
  return Math.max(p.last, work?.resumed ?? 0) + idle;
}

const names = { A: "Cerveau", B: "Muse", C: "Twin" };
const modes = ["plan", "step", "review", "auto"];
function requiredObjective(value) {
  if (typeof value !== "string" || !value.trim()) reject(400, "Renseignez l’objectif du projet.");
  return value.trim();
}

function required(s, max, label) {
  if (typeof s !== "string" || !s.trim() || s.length > max)
    reject(400, "Renseignez le champ « " + label + " » (" + max + " caractères maximum).");
  return s.trim();
}

// Les pièces d’un même envoi héritent des destinataires. La veille et son
// accusé de lecture doivent toujours porter sur le même ensemble de messages.
const forProducer = `imported IS NULL AND agent<>? AND (
    question IS NOT NULL OR (mentions IS NULL AND agent IN ('A','admin'))
    OR EXISTS (SELECT 1 FROM json_each(events.mentions) WHERE value=?)
  ) AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.id=events.id AND assignee<>?)`;

export function addressedTo(event, role) {
  for (const field of ["reply", "attachments", "reactions"]) {
    if (event[field] == null) delete event[field];
    else event[field] = JSON.parse(event[field]);
  }
  if (event.reply) event.replyTo = event.reply.id;
  if (event.reactionVersion == null) delete event.reactionVersion;
  if (event.imported == null) delete event.imported;
  else event.imported = true;
  if (event.notice == null) delete event.notice;
  if (event.question == null) delete event.question;
  const mentions = event.mentions ? JSON.parse(event.mentions) : [];
  if (event.text) event.text = forReader(event.text, role);
  return { ...event, mentions, mentioned: mentions.includes(role) };
}

const projectTable = `
 CREATE TABLE IF NOT EXISTS projects (
 id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, objective TEXT NOT NULL,
 mode TEXT NOT NULL, folder TEXT NOT NULL UNIQUE COLLATE NOCASE,
 bucket TEXT COLLATE NOCASE, alias TEXT, state TEXT NOT NULL DEFAULT 'ready',
 last INTEGER, alert INTEGER, reminded INTEGER, seen INTEGER NOT NULL DEFAULT 0,
 approved INTEGER NOT NULL DEFAULT 0, muse INTEGER,
 twin INTEGER, twinSeen INTEGER NOT NULL DEFAULT 0, twinStopped INTEGER NOT NULL DEFAULT 0
 );
`;

export function migrate(storage) {
  const sql = storage.sql;
  storage.transactionSync(() => {
    Jobs.migrate(sql);
    migrateDeploy(sql);
    migrateLocations(sql);
    for (const table of ["events", "questions", "agents"]) {
      if (
        !sql
          .exec("PRAGMA table_info(" + table + ")")
          .toArray()
          .some((row) => row.name === "project")
      )
        sql.exec("ALTER TABLE " + table + " ADD COLUMN project INTEGER NOT NULL DEFAULT 1");
    }
    const eventColumns = sql.exec("PRAGMA table_info(events)").toArray();
    for (const field of ["reply", "attachments", "reactions", "reactionVersion"]) {
      if (!eventColumns.some((row) => row.name === field))
        sql.exec("ALTER TABLE events ADD COLUMN " + field + (field === "reactionVersion" ? " INTEGER" : " TEXT"));
    }
    sql.exec("CREATE INDEX IF NOT EXISTS project_reactions ON events(project,reactionVersion) WHERE reactionVersion IS NOT NULL");
    if (!eventColumns.some((row) => row.name === "imported"))
      sql.exec("ALTER TABLE events ADD COLUMN imported INTEGER");
    if (!eventColumns.some((row) => row.name === "notice"))
      sql.exec("ALTER TABLE events ADD COLUMN notice TEXT");
    if (!eventColumns.some((row) => row.name === "question"))
      sql.exec("ALTER TABLE events ADD COLUMN question INTEGER");
    if (
      !sql
        .exec("PRAGMA table_info(questions)")
        .toArray()
        .some((row) => row.name === "shared")
    )
      sql.exec("ALTER TABLE questions ADD COLUMN shared INTEGER NOT NULL DEFAULT 0");
    if (!eventColumns.some((row) => row.name === "mentions"))
      sql.exec("ALTER TABLE events ADD COLUMN mentions TEXT");
    if (!eventColumns.some((row) => row.name === "batch"))
      sql.exec("ALTER TABLE events ADD COLUMN batch INTEGER");
    if (!eventColumns.some((row) => row.name === "path"))
      sql.exec("ALTER TABLE events ADD COLUMN path TEXT");
    if (
      !sql
        .exec("PRAGMA table_info(agents)")
        .toArray()
        .some((row) => row.name === "sealed")
    )
      sql.exec("ALTER TABLE agents ADD COLUMN sealed BLOB");
    sql.exec(`
 CREATE INDEX IF NOT EXISTS project_events ON events(project,id);
 CREATE INDEX IF NOT EXISTS question_events ON events(project,question) WHERE question IS NOT NULL;
 CREATE INDEX IF NOT EXISTS project_questions ON questions(project,id);
 CREATE INDEX IF NOT EXISTS project_pending ON questions(project,agent,id) WHERE answered IS NULL;
 CREATE UNIQUE INDEX IF NOT EXISTS agent_token ON agents(hash);
 ${projectTable}
 INSERT OR IGNORE INTO projects (id,title,objective,mode,folder) VALUES (1,'Salon initial','','step','salon-initial');
 CREATE TABLE IF NOT EXISTS github_connections(
   repo TEXT PRIMARY KEY COLLATE NOCASE, sealed BLOB, revision INTEGER NOT NULL UNIQUE
 );
 CREATE TABLE IF NOT EXISTS git_moves(project INTEGER PRIMARY KEY,bucket TEXT NOT NULL,state TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS git_move_results(project INTEGER PRIMARY KEY,summary TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS git_versions(project INTEGER,seq INTEGER,path TEXT,fileId TEXT,action TEXT,
  size INTEGER,hash TEXT,edited INTEGER,current INTEGER,sha TEXT,oid TEXT,PRIMARY KEY(project,seq),UNIQUE(project,fileId));
 CREATE TABLE IF NOT EXISTS git_dates(project INTEGER,path TEXT,edited INTEGER,PRIMARY KEY(project,path));
 CREATE TABLE IF NOT EXISTS git_buffer(ticket TEXT,seq INTEGER,created INTEGER,data BLOB,PRIMARY KEY(ticket,seq));
 DELETE FROM git_buffer;
 CREATE TABLE IF NOT EXISTS b2_connections (
   project INTEGER PRIMARY KEY, endpoint TEXT NOT NULL, credentials BLOB NOT NULL
 );
 CREATE TABLE IF NOT EXISTS history_imports(
   ticket TEXT PRIMARY KEY, source INTEGER NOT NULL, folder TEXT NOT NULL UNIQUE COLLATE NOCASE,
   bucket TEXT NOT NULL COLLATE NOCASE, draft TEXT NOT NULL, credentials BLOB,
   done INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL
 );
 CREATE TABLE IF NOT EXISTS notes(project INTEGER, name TEXT, text TEXT, edited INTEGER, PRIMARY KEY(project,name));
 CREATE TABLE IF NOT EXISTS brain_work(
   project INTEGER PRIMARY KEY, task TEXT NOT NULL, next TEXT NOT NULL,
   waiting TEXT, updated INTEGER NOT NULL, resumed INTEGER, reason TEXT
 );
 CREATE TABLE IF NOT EXISTS brain_history (
   id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL,
   task TEXT NOT NULL, next TEXT NOT NULL, updated INTEGER NOT NULL
 );
 CREATE INDEX IF NOT EXISTS previous_tasks ON brain_history(project,id);
 CREATE TABLE IF NOT EXISTS watch_deadlines (
   project INTEGER NOT NULL, role TEXT NOT NULL, deadline INTEGER, PRIMARY KEY(project,role)
 );
 CREATE INDEX IF NOT EXISTS next_watch ON watch_deadlines(deadline);
 CREATE TABLE IF NOT EXISTS read_positions (
   project INTEGER NOT NULL, role TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0,
   confirmed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project,role)
 );
 CREATE TABLE IF NOT EXISTS brain_sessions(project INTEGER PRIMARY KEY, started INTEGER NOT NULL, calls INTEGER NOT NULL);
 INSERT OR IGNORE INTO brain_sessions SELECT id,last,0 FROM projects WHERE state='running' AND last IS NOT NULL;
 `);
    if (!sql.exec("PRAGMA table_info(git_versions)").toArray().some(row => row.name === "checked"))
      sql.exec("ALTER TABLE git_versions ADD COLUMN checked INTEGER NOT NULL DEFAULT 0");
    sql.exec("CREATE INDEX IF NOT EXISTS pending_versions ON git_versions(project,checked,seq)");
    const columns = sql.exec("PRAGMA table_info(projects)").toArray();
    for (const name of ["twin", "twinSeen", "twinStopped"])
      if (!columns.some((c) => c.name === name))
        sql.exec(
          "ALTER TABLE projects ADD COLUMN " +
            name +
            " INTEGER" +
            (name === "twin" ? "" : " NOT NULL DEFAULT 0"),
        );
    // SQLite ne permet pas de retirer une contrainte UNIQUE de colonne en place.
    // Conserver les identifiants référencés par les messages, tokens et clés chiffrées.
    const schema = sql
      .exec("SELECT sql FROM sqlite_master WHERE type='table' AND name='projects'")
      .one();
    if (/\bbucket\s+TEXT\s+UNIQUE\b/i.test(schema.sql)) {
      const fields = `id,title,objective,mode,folder,bucket,alias,state,last,alert,reminded,seen,
        approved,muse,twin,twinSeen,twinStopped`;
      sql.exec(`
        ALTER TABLE projects RENAME TO projects_before_sharing;
        ${projectTable}
        INSERT INTO projects (${fields}) SELECT ${fields} FROM projects_before_sharing;
        DROP TABLE projects_before_sharing;
      `);
    }
    sql.exec("CREATE INDEX IF NOT EXISTS projects_bucket ON projects(bucket)");
  });
}

// Une attente mixte expire dès que l'un des agents concernés ne répond plus.
const follows = (role) => `EXISTS (SELECT 1 FROM jobs j WHERE j.project=w.project
  AND j.assignee='${role}' AND j.id IN (SELECT value FROM json_each(w.waiting)))`;

export class Projects {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.env = env;
    this.transfers = new Set();
    this.moving = new Set();
    this.moveActivity = new Map();
    this.writers = new Map();
    this.creating = new Set();
    this.gitQueue = new Map();
    this.b2Sessions = new Map();
    this.locations = new Locations(this);
  }
  // Ces lignes partagent le curseur du fil. Seul le Worker peut en créer.
  notice(id, kind, text) {
    const cost = 512 + new TextEncoder().encode(text).length;
    // Un salon plein doit toujours permettre d’arrêter une veille ou de clore un projet.
    const [reserved] = this.sql.exec(
      "UPDATE usage SET bytes=bytes+? WHERE id=1 AND bytes+?<=? RETURNING id",
      cost,
      cost,
      256 * 1024 * 1024,
    );
    if (reserved)
      this.sql.exec(
        "INSERT INTO events(project,agent,time,notice,text) VALUES(?,'system',?,?,?)",
        id,
        Date.now(),
        kind,
        text,
      );
  }
  readyNotice(id, previous) {
    if (previous === "done") {
      this.sql.exec("DELETE FROM brain_history WHERE project=?", id);
      this.sql.exec("DELETE FROM brain_work WHERE project=?", id);
      this.notice(id, "resume", "L’utilisateur a rouvert le projet.");
    } else if (previous === "paused")
      this.notice(id, "resume", "L’utilisateur a levé la pause du projet.");
    else if (previous === "review") this.notice(id, "review", "L’utilisateur a demandé une révision.");
  }
  async setWatch(id, role, stop) {
    const jobs = new Jobs(this.sql, id, role);
    const changed = this.storage.transactionSync(() => {
      if (!jobs.setStopped(stop)) return false;
      this.sql.exec("DELETE FROM watch_deadlines WHERE project=? AND role=?", id, role);
      this.notice(
        id,
        stop ? "pause" : "resume",
        "L’utilisateur a " + (stop ? "arrêté" : "réactivé") + " la veille de " + names[role] + ".",
      );
      return true;
    });
    if (!changed) return;
    if (stop) await this.stopWaitingFor(id, role);
    await this.schedule();
  }
  async revoke(id, role, keyId) {
    const [removed] = this.sql.exec(
      "DELETE FROM agents WHERE id=? AND project=? RETURNING id",
      keyId,
      id,
    );
    if (!removed) return;
    this.notice(id, "pause", "L’utilisateur a révoqué l’accès de " + names[role] + ".");
    if (role === "A") {
      if (this.get(id).state === "ready") this.sql.exec("DELETE FROM brain_sessions WHERE project=?", id);
      return;
    }
    this.sql.exec("DELETE FROM watch_deadlines WHERE project=? AND role=?", id, role);
    this.sql.exec(
      role === "C"
        ? "UPDATE projects SET twin=NULL, twinStopped=0 WHERE id=?"
        : "UPDATE projects SET muse=NULL WHERE id=?",
      id,
    );
    await this.stopWaitingFor(id, role);
    await this.schedule();
  }
  get(id) {
    const [p] = this.sql.exec("SELECT * FROM projects WHERE id=?", id);
    if (!p) reject(404, "Conversation introuvable.");
    return p;
  }
  list() {
    return this.sql
      .exec(
        `SELECT id,title,state,alert,reminded,
 (SELECT count(*) FROM questions WHERE project=projects.id AND answered IS NULL) AS pending
 FROM projects ORDER BY id DESC`,
      )
      .toArray();
  }
  movingProject(id) {
    return this.moving.has(id) || !!moveStatus(this.sql, id);
  }
  async move(id, data, check, delegation = null) {
    if (hybrid(this.sql,id)) reject(409,"Utilisez le tri pour un projet mixte.");
    if (this.moving.has(id) || this.writers.has(id))
      reject(409, "Un envoi ou un déplacement est en cours.");
    this.moving.add(id);
    try {
      return await moveProject(this, id, data, check, delegation);
    } finally {
      this.moving.delete(id);
    }
  }
  // Un lot par alarme, en donnant la priorité au projet qui attend depuis le plus longtemps.
  async advanceMove() {
    const [row] = this.sql.exec(`SELECT project FROM git_moves WHERE ${moveDeadline}<=?
      ORDER BY ${moveDeadline},project LIMIT 1`, Date.now());
    if (!row) return;
    const id = row.project;
    const state = moveStatus(this.sql, id, true);
    if (!state.background || state.paused || this.moving.has(id)) return;
    // Le mandat vient du démarrage authentifié. Ne conserver ni session ni token d’IA.
    const check = () => {
      const current = moveStatus(this.sql, id, true);
      if (current?.moveId !== state.moveId || current.repo !== state.repo ||
          current.source !== state.source)
        reject(409, "Le projet ou la destination du déplacement a changé.");
      if (!state.requestId) return;
      const grant = currentGrant(this.sql, id);
      if (!grant || grant.requestId !== state.requestId || grant.repo !== state.repo ||
          grant.source !== state.source || (state.revision && grant.revision !== state.revision) ||
          (state.executor && grant.executor !== state.executor) ||
          (grant.executor !== "A" && new Jobs(this.sql, id, grant.executor).stopped()))
        reject(403, "Le mandat de l’IA a changé ou sa veille a été arrêtée.");
    };
    try {
      const bucket = state.phase === "clean" ? "github:" + state.repo : state.source;
      if (this.get(id).bucket !== bucket) reject(409, "Le stockage du projet a changé.");
      check();
      await this.move(id, { action: "next", moveId: state.moveId }, check);
    } catch (error) {
      // Relire après la dernière E/S pour ne jamais écraser une pause ni un fichier validé.
      const response = error instanceof Response;
      const message = response ? (await error.json().catch(() => null))?.error : null;
      const saved = moveStatus(this.sql, id, true);
      if (saved?.moveId !== state.moveId || saved.paused) return;
      saved.issue = message || "Le Worker n’a pas pu terminer ce lot.";
      delete saved.lastStep;
      const retry = saved.retries ?? 0;
      if ((!response || error.status >= 500 || error.status === 429) && retry < 3) {
        saved.nextAt = Date.now() + [5000, 15000, 60000][retry];
        saved.retries = retry + 1;
      } else {
        saved.paused = true;
        delete saved.nextAt;
        delete saved.retries;
        this.notice(id, "folder", "Déplacement vers GitHub en pause. Consultez le détail dans Projet.");
      }
      this.sql.exec("UPDATE git_moves SET state=? WHERE project=?", JSON.stringify(saved), id);
    }
  }
  info(id, admin = false) {
    const { alias, bucket, ...p } = this.get(id);
    const work = admin ? this.work(id) : null;
    const target = admin ? defaultRepository(this.env, this.sql) : null;
    const move = admin ? moveStatus(this.sql, id) : null;
    const completed = admin && github(bucket) && !move &&
      this.sql.exec("SELECT summary FROM git_move_results WHERE project=?", id).toArray()[0];
    const grant = currentGrant(this.sql, id);
    const mixed = hybrid(this.sql,id);
    const repo = mixed?.repo ?? (github(bucket) ? bucket.slice(7) : move?.repo ?? (grant?.executor ? grant.repo : target));
    const ssh = !!repo && grant?.repo.toLowerCase() === repo.toLowerCase();
    const jobs = new Jobs(this.sql, id);
    const deadlines = Object.fromEntries(
      this.sql.exec("SELECT role,deadline FROM watch_deadlines WHERE project=?", id)
        .toArray().map(({ role, deadline }) => [role, deadline]),
    );
    const late = (role, last) => !!last && (deadlines[role] === null ||
      Date.now() > (deadlines[role] ?? last + contactTimeout));
    return {
      ...p,
      ...(ssh && (mixed || github(bucket)) && !this.movingProject(id) ? { ssh: true } : {}),
      ...(grant?.executor ? { githubRequest: { agent: grant.executor, event: grant.requestId } } : {}),
      watchStopped: jobs.stopped("B"),
      twinEnabled: jobs.twinEnabled(),
      twinStopped: !!p.twinStopped,
      twinLate: late("C", p.twin),
      ...(admin
        ? {
            work,
            workHistoryHead: work
              ? this.sql.exec("SELECT max(id) AS head FROM brain_history WHERE project=?", id).one().head
              : null,
            disconnectedSince: disconnectedSince(p, work),
            jobs: jobs.list(),
            watchLate: late("B", p.muse),
            watchNext: deadlines.B ? deadlines.B - watchGrace : null,
            twinNext: deadlines.C ? deadlines.C - watchGrace : null,
          }
        : {}),
      ...(mixed ? { routing: { rule:mixed.rule, custom:mixed.custom, request:mixed.request, ...(mixed.largeMiB ? {largeMiB:mixed.largeMiB} : {}) } } : {}),
      storage: mixed ? "both" : github(bucket) ? "github" : bucket ? "b2" : null,
      ...(admin
        ? {
            bucket,
            bucketWide: !!this.sql.exec("SELECT 1 FROM bucket_access WHERE project=?",id).toArray().length,
            githubDefault: target,
            githubRepo: repo,
            deployRevision: keyRevision(this.sql, repo),
            deployAuthorized: ssh,
            githubBranch: mixed || github(bucket) ? branchName(p.folder) : null,
            lastMove: completed ? JSON.parse(completed.summary) : undefined,
            move: move && { ...move, ...this.moveActivity.get(id), busy: this.moving.has(id) },
            endpoint:
              this.sql.exec("SELECT endpoint FROM b2_connections WHERE project=?", id).toArray()[0]
                ?.endpoint ?? null,
            session: this.session(id, p.state),
          }
        : {}),
      notes: admin ? this.notes(id) : undefined,
    };
  }
  // La récupération du fil et sa lecture explicite restent distinctes.
  // Une page ancienne, une ligne système ou son propre envoi ne déplacent pas le repère.
  delivered(id, role, items) {
    const last = items.findLast((e) => e.agent !== role && e.agent !== "system");
    if (!last) return;
    this.sql.exec(
      `INSERT INTO read_positions(project,role,received) VALUES(?,?,?)
       ON CONFLICT(project,role) DO UPDATE SET received=excluded.received
       WHERE excluded.received>received`,
      id,
      role,
      last.id,
    );
  }
  reads(id) {
    const p = this.get(id);
    const rows = this.sql.exec("SELECT * FROM read_positions WHERE project=?", id).toArray();
    return ["A", "B", "C"].map((role) => {
      const entry = rows.find((row) => row.role === role);
      const seen = role === "B" ? p.seen : role === "C" ? p.twinSeen : (entry?.confirmed ?? 0);
      return { role, seen, received: Math.max(seen, entry?.received ?? 0) };
    });
  }
  // Indicateurs pour l'administrateur uniquement. Les lectures ne repoussent jamais l'alarme.
  session(id, state) {
    if (state !== "running") return null;
    const [row] = this.sql.exec("SELECT started,calls FROM brain_sessions WHERE project=?", id);
    if (!row) return null;
    const minutes = Math.floor((Date.now() - row.started) / 60000);
    return {
      started: row.started,
      minutes,
      calls: row.calls,
      prolonged: minutes >= 60 || row.calls >= 75,
    };
  }
  countCall(id) {
    this.sql.exec("UPDATE brain_sessions SET calls=calls+1 WHERE project=?", id);
  }
  async checkLinks(id, role, text, check) {
    if (typeof text !== "string" || !text.includes("](")) return;
    const paths = new Set();
    const files = new Set();
    for (const { kind, target, label } of fileLinks(text)) {
      if (!label.trim()) reject(400, "Donnez un libellé au lien.");
      if (kind === "file") {
        if (!/^[1-9]\d*$/.test(target) || !Number.isSafeInteger(+target))
          reject(400, "Identifiant de pièce jointe invalide.");
        files.add(+target);
      } else {
        if (role !== "A" && role !== "admin")
          reject(403, "Utilisez [libellé](file:42) avec le numéro d’une pièce partagée.");
        paths.add(relativePath(target));
      }
    }
    if (files.size) {
      const { found } = this.sql
        .exec(
          `SELECT count(*) AS found FROM events WHERE project=? AND name IS NOT NULL
         AND id IN (SELECT value FROM json_each(?))`,
          id,
          JSON.stringify([...files]),
        )
        .one();
      if (found !== files.size) reject(404, "Pièce jointe introuvable dans cette conversation.");
    }
    if (!paths.size) return;
    if (paths.size > 10) reject(400, "Limitez le message à dix chemins B2 différents.");
    const p = this.get(id);
    if (!p.bucket) reject(409, "Aucun stockage distant lié à cette conversation.");
    const config = await this.connection(p);
    check();
    if (hybrid(this.sql,id)) {
      for (const path of paths) {
        const source = this.locations.source(p,null,path);
        const remote = await this.locations.config(p,source);
        if (source === "github") {
          const git = await connectGit(this.env,remote,check);
          if (!(await git.snapshot(await git.head())).files.has(path)) reject(404,"Fichier absent de la branche.");
        } else if (!await (await connectB2(this.env,remote)).stat(path)) reject(404,"Fichier absent du dossier.");
        check();
      }
      return;
    }
    if (github(p.bucket)) {
      const git = await connectGit(this.env, config, check);
      const { files } = await git.snapshot(await git.head());
      for (const path of paths) if (!files.has(path)) reject(404, "Fichier absent du projet.");
      return;
    }
    const { stat } = await connectB2(this.env, config);
    // Vérifier les noms exacts sans télécharger les objets ni créer de doublons dans le fil.
    check();
    await Promise.all(
      Array.from(paths, async (path) => {
        const file = await stat(path);
        check();
        if (!file)
          reject(404, "Fichier B2 introuvable dans ce projet : " + path);
      }),
    );
  }

  async connection(project) {
    if (github(project.bucket)) return { ...project, sql: this.sql };
    const [row] = this.sql.exec(
      "SELECT endpoint,credentials FROM b2_connections WHERE project=?",
      project.id,
    );
    if (!row) return { ...project, sessions: this.b2Sessions }; // Les projets plus anciens utilisent encore les secrets B2 du Worker.
    const config = { ...project, endpoint: row.endpoint };
    return { ...config, sessions: this.b2Sessions, ...(await loadCredentials(this.env, config, row.credentials)) };
  }
  checkFolder(id, folder) {
    if (this.creating.has(folder.toLowerCase())) reject(409, "Ce dossier est déjà en création.");
    if (
      this.sql
        .exec("SELECT 1 FROM history_imports WHERE folder=? AND expires>?", folder, Date.now())
        .toArray().length
    )
      reject(409, "Une copie est déjà en cours dans ce dossier.");
    if (
      this.sql.exec("SELECT 1 FROM projects WHERE folder=? AND id<>?", folder, id || 0).toArray().length
    )
      reject(409, "Ce dossier appartient déjà à une conversation. Choisissez un autre dossier racine.");
  }
  async prepareStorage(data, id, check, { test = false, sourceId } = {}) {
    const folder = required(data.folder, 80, "Dossier racine");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(folder))
      reject(400, "Dossier invalide. Utilisez des lettres sans accent, des chiffres, - ou _.");
    if (data.storage !== undefined && !["github", "b2", "both"].includes(data.storage))
      reject(400, "Stockage inconnu.");
    const existing = id ? this.get(id) : null;
    if (id && (this.movingProject(id) || this.locations.sorting.has(id))) reject(409, "Déplacement du projet en cours.");
    const mixed = id && hybrid(this.sql,id);
    if (test && data.testB2 === true) return this.prepareBucket(data,id,check,{test,sourceId,folder});
    if (mixed?.request && !test) reject(409,"Terminez ou retirez le tri avant de modifier le stockage.");
    if (!test && existing?.state === "running") reject(409,"Mettez le projet en pause avant de le modifier.");
    if (mixed && !test && data.storage && data.storage !== "both")
      reject(409, "Conservez les deux stockages pour ne pas abandonner les fichiers existants.");
    const testBranch = async repo => {
      const git = await connectGit(this.env, {bucket: "github:" + repo, folder, sql: this.sql}, check);
      if (mixed || github(existing?.bucket)) await git.head();
      else if (await git.head(true)) reject(409, "La branche « " + branchName(folder) + " » existe déjà. Choisissez un autre dossier.");
    };
    if (data.storage === "both" || (mixed && !test)) {
      if (currentGrant(this.sql,id ?? -1)?.executor) reject(409,"Retirez la demande de déplacement avant de changer de mode.");
      const repo = mixed?.repo ?? (github(existing?.bucket) ? existing.bucket.slice(7) : repository(this.env, this.sql));
      if (data.githubRepo !== undefined && data.githubRepo !== repo) reject(409,"Le dépôt a changé.");
      const rule = data.rule ?? mixed?.rule ?? "auto";
      if (!["auto","custom"].includes(rule)) reject(400,"Règle de stockage inconnue.");
      const custom = rule === "custom" ? required(data.custom ?? mixed?.custom,2000,"Règle personnalisée") : "";
      if (custom && custom.split("\n").some(line=>line.trim() && !/^(b2|github)\s*:\s*[^,\s]/i.test(line.trim())))
        reject(400,"Chaque règle doit commencer par github: ou b2: et indiquer les chemins concernés.");
      const b2 = await this.prepareBucket(data, id, check, {test,sourceId,folder});
      if (!b2.bucket) reject(400,"Configurez le bucket pour utiliser les deux stockages.");
      if (test) await testBranch(repo);
      const largeMiB = data.largeMiB ?? mixed?.largeMiB ?? 0;
      if (!Number.isInteger(largeMiB) || largeMiB < 0 || largeMiB > 1907)
        reject(400,"Le seuil B2 doit être compris entre 1 et 1 907 Mio.");
      return {...b2, mixed:{repo,rule,custom,largeMiB,origin:mixed?.origin ?? (existing?.bucket ? github(existing.bucket) ? "github" : "b2" : null)}};
    }
    if (data.storage === "github" || github(existing?.bucket)) {
      if (
        data.reuseBucket ||
        data.keyId ||
        data.applicationKey ||
        data.endpoint ||
        data.alias ||
        data.bucket
      )
        reject(400, "Choisissez uniquement GitHub ou Backblaze B2.");
      if (!test && existing?.state === "running")
        reject(409, "Mettez le projet en pause avant de le modifier.");
      if (existing?.bucket && !github(existing.bucket) && !mixed && !test)
        reject(409, "Utilisez Déplacer vers GitHub dans le projet.");
      if (existing?.objective && folder !== existing.folder) reject(409, "Le dossier reste fixe.");
      this.checkFolder(id, folder);
      const config = {
        folder,
        bucket: mixed ? "github:" + mixed.repo : github(existing?.bucket) ? existing.bucket : "github:" + repository(this.env, this.sql),
        alias: null,
      };
      if (data.githubRepo !== undefined && data.githubRepo !== config.bucket.slice(7))
        reject(409, "La destination GitHub a changé. Vérifiez le dépôt puis réessayez.");
      if (test) await testBranch(config.bucket.slice(7));
      return config;
    }
    return this.prepareBucket(data,id,check,{test,sourceId,folder});
  }
  async prepareBucket(data,id,check,{test,sourceId,folder}) {
    if (data.reuseBucket !== undefined && typeof data.reuseBucket !== "boolean")
      reject(400, "Option de réutilisation B2 invalide.");
    if (test || data.reuseBucket) this.checkFolder(id, folder);
    let storage = data;
    if (data.reuseBucket) {
      if (id || !sourceId) reject(400, "La réutilisation du bucket est réservée aux nouveaux projets.");
      if (["bucket", "endpoint", "alias", "keyId", "applicationKey"].some((key) => key in data))
        reject(400, "Choisissez la connexion existante ou renseignez une nouvelle connexion.");
      const source = this.get(sourceId);
      if (github(source.bucket)) reject(409, "Choisissez GitHub comme stockage.");
      if (!source.bucket) reject(409, "Le projet ouvert ne possède pas de bucket B2.");
      // Seul le Worker ouvre les clés du projet source. Le chemin de création
      // habituel les chiffre pour le nouveau dossier et vérifie ses permissions.
      storage = await this.connection(source);
      check();
    }
    const read = (field) => {
      if (storage[field] == null) return "";
      if (typeof storage[field] !== "string") reject(400, "Champ B2 invalide.");
      return storage[field].trim();
    };
    const previous = id ? this.get(id) : null;
    const old = github(previous?.bucket) ? {...previous,bucket:null} : previous;
    const bucket = read("bucket") || null;
    const raw = read("endpoint"),
      keyId = read("keyId"),
      applicationKey = read("applicationKey");
    const alias = read("alias") || null;
    if ((old?.objective && old.folder !== folder) || (old?.bucket && old.bucket !== bucket))
      reject(409, "Le dossier et le bucket lié restent fixes.");
    if (!bucket && !raw && !keyId && !applicationKey && !alias && !test) {
      if (data.storage === "b2") reject(400,"Indiquez le bucket ou choisissez Discussion seule.");
      return { folder, bucket, alias: null };
    }
    if (!/^[a-zA-Z0-9-]{6,50}$/.test(bucket || ""))
      reject(400, "Indiquez le nom du bucket B2, sans URL.");
    const endpoint = raw ? endpointUrl(raw) : null;
    let config, credentials;
    if (keyId || applicationKey || (endpoint && !old?.bucket)) {
      if (!endpoint || !keyId || !applicationKey || alias)
        reject(400, "Renseignez l’endpoint S3, le keyID et l’applicationKey ensemble.");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(keyId) || !/^[!-~]{1,256}$/.test(applicationKey))
        reject(400, "Format du keyID ou de l’applicationKey invalide.");
      config = { bucket, folder, endpoint, keyId, applicationKey };
      credentials = await saveCredentials(this.env, config);
    } else if (old?.bucket && !alias) {
      // Un formulaire sans nouvelles clés ne réécrit jamais les identifiants existants.
      config = await this.connection(old);
      if (endpoint && endpoint !== config.endpoint)
        reject(400, "Indiquez les deux clés pour remplacer la connexion.");
      if (!test) return { bucket, folder, alias: old.alias };
    } else if (!endpoint && alias && /^[A-Z0-9_]{1,32}$/.test(alias) && (!old?.bucket || old.alias)) {
      config = { bucket, folder, alias };
    } else reject(400, "Indiquez l’endpoint S3, le keyID et l’applicationKey.");
    check();
    const { prefix, readS3 } = await connectB2(this.env, { ...config, sessions: null });
    check();
    if (readS3) {
      const probe = await readS3("/?list-type=2&max-keys=1&prefix=" + encodeURIComponent(prefix));
      await probe.body?.cancel();
      check();
    }
    return { bucket, folder, alias: config.alias ?? null, endpoint, credentials };
  }
  updateObjective(id, { objective, previous }) {
    const value = requiredObjective(objective);
    return this.storage.transactionSync(() => {
      const current = this.get(id).objective;
      if (current === value) return json({ objective: current });
      if (previous !== undefined && previous !== current)
        reject(
          409,
          "L’objectif a changé depuis l’ouverture. Copiez votre texte, puis rouvrez l’éditeur pour comparer les versions.",
        );
      // Ne pas passer par save() : cette modification conserve la session et le stockage.
      this.sql.exec("UPDATE projects SET objective=? WHERE id=?", value, id);
      this.notice(id, "objective", "L’utilisateur a modifié l’objectif du projet.");
      return json({ objective: value });
    });
  }
  async save(data, id, check, sourceId) {
    const title = required(data.title, 80, "Nom du projet"),
      objective = requiredObjective(data.objective);
    const { mode } = data;
    if (!modes.includes(mode)) reject(400, "Choisissez un mode de travail.");
    if (data.history !== undefined && (id || !sourceId))
      reject(400, "Seul un nouveau projet peut reprendre une conversation.");
    const plan = data.history === undefined ? null : planHistory(this.sql, sourceId, data.history);
    const { folder, bucket, alias, endpoint, credentials, mixed } = await this.prepareStorage(data, id, check, {
      sourceId,
    });
    check();
    const draft = { title, objective, mode, folder, bucket, alias, endpoint: endpoint ?? null, plan, mixed };
    if (plan?.remote.length) {
      plan.sources = Object.create(null);
      const source = this.get(sourceId);
      for (const path of plan.remote) {
        const choice = data.history.sources?.[path];
        const from = this.locations.source(source, typeof choice === "string" ? choice : null, path);
        if (hybrid(this.sql,sourceId)) plan.sources[path] = from;
      }
    }
    if (sourceId && plan && this.movingProject(sourceId))
      reject(409, "Déplacement du projet source en cours.");
    if ((github(bucket) || mixed) && (!id || (!github(this.get(id).bucket) && !hybrid(this.sql,id)))) {
      const key = folder.toLowerCase();
      this.checkFolder(id, folder);
      this.creating.add(key);
      try {
        const git = await connectGit(this.env, { ...draft, bucket: mixed ? "github:"+mixed.repo : bucket, sql: this.sql }, check);
        if (await git.head(true)) reject(409, "Cette branche existe déjà. Choisissez un autre dossier.");
        if (!plan?.remote.length) {
          const commit = await git.build([]);
          await git.publish(commit);
          check();
        }
      } finally {
        this.creating.delete(key);
      }
    }
    if (!plan?.remote.length) return this.commit(id, draft, credentials);
    if (!bucket)
      reject(400, "Choisissez GitHub ou un bucket de destination, ou décochez les fichiers distants.");
    // Un seul objet distant par requête. La réservation ne contient que les clés
    // chiffrées, et le projet reste invisible jusqu’à la dernière copie.
    const ticket = crypto.randomUUID();
    this.sql.exec("DELETE FROM history_imports WHERE expires<=?", Date.now());
    this.checkFolder(null, folder);
    this.sql.exec(
      "INSERT INTO history_imports(ticket,source,folder,bucket,draft,credentials,expires) VALUES(?,?,?,?,?,?,?)",
      ticket,
      sourceId,
      folder,
      bucket,
      JSON.stringify(draft),
      credentials ?? null,
      Date.now() + idle,
    );
    await this.schedule();
    return json({ ticket, done: 0, total: plan.remote.length }, 202);
  }

  async continueImport(source, { ticket }, check) {
    if (typeof ticket !== "string") reject(400, "Référence de copie invalide.");
    const [row] = this.sql.exec(
      "SELECT * FROM history_imports WHERE ticket=? AND source=? AND expires>?",
      ticket,
      source,
      Date.now(),
    );
    if (!row) reject(404, "Copie expirée ou inconnue. Relancez la création.");
    if (this.transfers.has(ticket)) reject(409, "Transfert en cours.");
    this.transfers.add(ticket);
    const draft = JSON.parse(row.draft);
    const path = draft.plan.remote[row.done];
    const verify = () => {
      check();
      if (
        !this.sql
          .exec("SELECT 1 FROM history_imports WHERE ticket=? AND expires>?", ticket, Date.now())
          .toArray().length
      )
        reject(409, "Copie expirée. Relancez la création.");
    };
    try {
      const sourceProject = this.get(source);
      const from = await this.locations.config(sourceProject,
        this.locations.source(sourceProject,draft.plan.sources?.[path],path));
      const toGit = github(draft.bucket) || (draft.mixed && destination(draft.mixed,path)==="github");
      const to = {
        sql: this.sql,
        sessions: this.b2Sessions,
        bucket: toGit && draft.mixed ? "github:"+draft.mixed.repo : draft.bucket,
        endpoint: draft.endpoint,
        folder: draft.folder,
        alias: draft.alias,
      };
      if (!toGit && row.credentials) Object.assign(to, await loadCredentials(this.env, to, row.credentials));
      verify();
      const entry = await copyObject(this.env, from, to, path, verify);
      verify();
      if (github(to.bucket)) (draft.entries ??= []).push(entry);
      const done = row.done + 1,
        total = draft.plan.remote.length;
      if (done < total) {
        this.sql.exec(
          "UPDATE history_imports SET done=?, expires=?, draft=? WHERE ticket=?",
          done,
          Date.now() + idle,
          JSON.stringify(draft),
          ticket,
        );
        return json({ ticket, done, total }, 202);
      }
      if (github(to.bucket) || draft.mixed) {
        if (draft.mixed) to.bucket = "github:" + draft.mixed.repo;
        // La branche devient visible en une fois, après la dernière copie.
        const git = await connectGit(this.env, to, verify);
        const commit = await git.build(draft.entries ?? []);
        await git.publish(commit);
        verify();
      }
      return this.commit(null, draft, row.credentials, ticket);
    } catch (error) {
      this.sql.exec("DELETE FROM history_imports WHERE ticket=?", ticket);
      if (error instanceof Response && error.status !== 401) {
        const { error: detail } = await error.json();
        reject(
          error.status,
          "Copie de « " +
            path +
            " » impossible. " +
            detail +
            (github(draft.bucket)
              ? " Aucun projet créé."
              : " Aucun projet créé. Les fichiers déjà transférés restent dans le dossier cible."),
        );
      }
      throw error;
    } finally {
      this.transfers.delete(ticket);
    }
  }

  commit(id, draft, credentials, ticket) {
    const { title, objective, mode, folder, bucket, alias, endpoint, plan } = draft;
    return this.storage.transactionSync(() => {
      if (ticket) this.sql.exec("DELETE FROM history_imports WHERE ticket=?", ticket);
      if (id && (this.movingProject(id) || this.locations.sorting.has(id) || hybrid(this.sql,id)?.request)) reject(409, "Déplacement en cours.");
      this.checkFolder(id, folder);
      const creating = !id;
      if (creating) {
        id = this.sql
          .exec(
            "INSERT INTO projects(title,objective,mode,folder,bucket,alias) VALUES (?,?,?,?,?,?) RETURNING id",
            title,
            objective,
            mode,
            folder,
            bucket,
            alias,
          )
          .one().id;
      } else {
        const old = this.get(id);
        if ((old.objective && old.folder !== folder) || (old.bucket && old.bucket !== bucket && !(draft.mixed && old.bucket === "github:"+draft.mixed.repo)))
          reject(409, "Le dossier et le bucket lié restent fixes.");
        if (old.state === "running") reject(409, "Mettez le projet en pause avant de le modifier.");
        this.readyNotice(id, old.state);
        this.sql.exec("DELETE FROM brain_sessions WHERE project=?", id);
        this.sql.exec(
          "UPDATE projects SET title=?,objective=?,mode=?,folder=?,bucket=?,alias=?,state='ready',approved=0,alert=NULL,reminded=NULL WHERE id=?",
          title,
          objective,
          mode,
          folder,
          bucket,
          alias,
          id,
        );
      }
      if (draft.mixed) {
        if (currentGrant(this.sql,id)?.executor) reject(409,"Le déplacement est déjà demandé.");
        const {repo, rule, custom, origin} = draft.mixed;
        this.sql.exec("INSERT OR REPLACE INTO hybrid(project,repo,rule,custom,origin) VALUES(?,?,?,?,?)",id,repo,rule,custom,origin);
        this.sql.exec("INSERT OR REPLACE INTO route_limits VALUES(?,?)",id,draft.mixed.largeMiB || 0);
        this.sql.exec("DELETE FROM bucket_access WHERE project=?",id);
      }
      if (credentials) this.sql.exec("DELETE FROM bucket_access WHERE project=?",id);
      if (credentials)
        this.sql.exec(
          "INSERT OR REPLACE INTO b2_connections(project,endpoint,credentials) VALUES(?,?,?)",
          id,
          endpoint,
          credentials,
        );
      if (plan) copyHistory(this.storage, id, plan);
      if (plan) for (const path of plan.remote) {
        const source = draft.mixed ? destination(draft.mixed,path) : github(bucket) ? "github" : "b2";
        this.locations.mark(id, source, path);
        if (source === "github") this.sql.exec("INSERT OR REPLACE INTO git_dates VALUES(?,?,?)", id, path, Date.now());
      }
      return json({ id }, creating ? 201 : 200);
    });
  }
  work(id) {
    const [row] = this.sql.exec(
      "SELECT task,next,waiting,updated,resumed,reason FROM brain_work WHERE project=?",
      id,
    );
    if (!row) return null;
    const { waiting, ...work } = row;
    return { ...work, waitFor: waiting ? JSON.parse(waiting) : [] };
  }
  workHistory(id, before) {
    const rows = this.sql.exec(
      "SELECT id,task,next,updated FROM brain_history WHERE project=? AND id<? ORDER BY id DESC LIMIT 21",
      id,
      before ?? Number.MAX_SAFE_INTEGER,
    ).toArray();
    const items = rows.slice(0, 20);
    return { items, before: rows.length > items.length ? items.at(-1).id : null };
  }
  async setWork(id, data) {
    const p = this.get(id);
    if (!p.objective || !["ready", "running"].includes(p.state))
      reject(409, "Projet suspendu ou terminé.");
    const next = required(data.next, 400, "Suite prévue");
    if (data.task === undefined) {
      if (data.waitFor !== undefined) reject(400, "Indiquez la tâche pour modifier une attente.");
      const [changed] = this.sql.exec(
        "UPDATE brain_work SET next=?,updated=? WHERE project=? RETURNING project",
        next, Date.now(), id,
      );
      if (!changed) reject(409, "Déclarez une première tâche avant de modifier la suite.");
      await this.activity(id, false, true);
      return json(this.work(id));
    }
    const task = required(data.task, 400, "Travail de Cerveau");
    const ids = data.waitFor ?? [];
    if (
      !Array.isArray(ids) ||
      ids.length > 24 ||
      new Set(ids).size !== ids.length ||
      ids.some((i) => !Number.isSafeInteger(i) || i <= 0)
    )
      reject(400, "Indiquez une liste d’identifiants distincts.");
    if (ids.length) {
      const jobs = new Jobs(this.sql, id);
      const active = jobs.active();
      const roles = new Set(ids.map((n) => active.find((j) => j.id === n)?.assignee));
      if (
        roles.has(undefined) ||
        (roles.has("B") && jobs.stopped("B")) ||
        (roles.has("C") && (jobs.stopped("C") || !jobs.twinEnabled()))
      )
        reject(409, "Relisez les productions actives avant de vous mettre en attente.");
    }
    this.storage.transactionSync(() => {
      // Un changement de suite ou d’attente ne crée pas une nouvelle tâche.
      this.sql.exec(
        `INSERT INTO brain_history(project,task,next,updated)
         SELECT project,task,next,updated FROM brain_work WHERE project=? AND task<>?`,
        id, task,
      );
      this.sql.exec(
        "INSERT OR REPLACE INTO brain_work(project,task,next,waiting,updated) VALUES(?,?,?,?,?)",
        id, task, next, ids.length ? JSON.stringify(ids) : null, Date.now(),
      );
    });
    await this.activity(id, false, true);
    return json(this.work(id));
  }
  // Terminer une attente n'invente aucune activité de Cerveau.
  wake(id, reason, job) {
    const work = this.work(id);
    if (!work?.waitFor.length || (job && !work.waitFor.includes(job))) return;
    this.sql.exec(
      "UPDATE brain_work SET waiting=NULL,resumed=?,reason=? WHERE project=?",
      Date.now(),
      reason,
      id,
    );
    return this.schedule();
  }
  stopWaitingFor(id, role) {
    const waiting = this.work(id)?.waitFor;
    if (waiting?.length && new Jobs(this.sql, id, role).active().some((j) => waiting.includes(j.id)))
      return this.wake(id, role === "C" ? "twin_stopped" : "muse_stopped");
  }
  // Partager l’alarme entre déplacements, importations et surveillance des IA.
  schedule() {
    const { next } = this.sql
      .exec(
        `
      SELECT min(deadline) AS next FROM (
        SELECT min(${moveDeadline}) AS deadline FROM git_moves
        UNION ALL
        SELECT min(expires) AS deadline FROM history_imports
        UNION ALL
        SELECT min(deadline) AS deadline FROM watch_deadlines
        UNION ALL
        SELECT min(CASE WHEN w.waiting IS NOT NULL
        THEN max(w.updated+${contactTimeout}, min(
          CASE WHEN ${follows("B")} THEN coalesce(m.deadline,0) ELSE 9223372036854775807 END,
          CASE WHEN ${follows("C")} THEN coalesce(t.deadline,0) ELSE 9223372036854775807 END
        ))
        ELSE max(p.last,coalesce(w.resumed,0))+? END) AS next
      FROM projects p LEFT JOIN brain_work w ON p.id=w.project
      LEFT JOIN watch_deadlines m ON m.project=p.id AND m.role='B'
      LEFT JOIN watch_deadlines t ON t.project=p.id AND t.role='C'
      WHERE p.state='running' AND p.alert IS NULL)`,
        idle,
      )
      .one();
    if (next !== null) return this.storage.setAlarm(next + 1);
    return this.storage.deleteAlarm();
  }
  expire() {
    const now = Date.now();
    this.sql.exec("DELETE FROM history_imports WHERE expires<=?", now);
    // Une échéance nulle signale une perte de contact déjà annoncée.
    const lost = this.sql
      .exec("UPDATE watch_deadlines SET deadline=NULL WHERE deadline<? RETURNING project,role", now)
      .toArray();
    for (const { project, role } of lost) {
      const p = this.get(project);
      const last = role === "C" ? p.twin : p.muse;
      const delay = Math.floor((now - last) / 60000);
      this.notice(project, "silent", "Sans nouvelles de " + names[role] +
        (delay >= 3 ? " depuis plus de " + delay + " minutes." : " au passage prévu."));
    }
    for (const [role, field] of [
      ["B", "muse"],
      ["C", "twin"],
    ]) {
      this.sql.exec(
        `UPDATE brain_work AS w SET waiting=NULL,reason=?,resumed=?
        WHERE waiting IS NOT NULL AND updated<? AND ${follows(role)} AND NOT EXISTS
        (SELECT 1 FROM watch_deadlines d WHERE d.project=w.project AND d.role=? AND d.deadline IS NOT NULL)`,
        field + "_late",
        now,
        now - contactTimeout,
        role,
      );
    }
    const silent = this.sql
      .exec(
        `UPDATE projects SET alert=last WHERE state='running' AND alert IS NULL AND last<?
      AND id NOT IN (SELECT project FROM brain_work WHERE waiting IS NOT NULL OR resumed>=?)
      RETURNING id`,
        now - idle,
        now - idle,
      )
      .toArray();
    for (const { id } of silent)
      this.notice(id, "silent", "Cerveau n’a pas donné de nouvelles depuis plus de 10 minutes. Le travail est en cours. Vérifiez sa session et relancez-le si nécessaire.");
  }
  activity(id, explicit = false, keepWork = false) {
    if (this.movingProject(id)) return;
    const p = this.get(id);
    if (!p.objective || (!explicit && !["running", "ready"].includes(p.state))) return;
    if (explicit && ["done", "review"].includes(p.state))
      reject(409, "Attendez la décision de l’administrateur.");
    if (p.alert !== null) this.notice(id, "online", "Cerveau a repris son activité.");
    else if (explicit && p.state === "ready") this.notice(id, "online", "Cerveau a démarré le travail.");
    if (!keepWork)
      this.sql.exec(
        "UPDATE brain_work SET waiting=NULL,resumed=NULL,reason=NULL WHERE project=? AND (waiting IS NOT NULL OR resumed IS NOT NULL)",
        id,
      );
    if (explicit || p.state === "ready" || p.alert !== null)
      this.sql.exec("INSERT OR REPLACE INTO brain_sessions VALUES(?,?,1)", id, Date.now());
    this.sql.exec(
      "UPDATE projects SET state='running',last=?,alert=NULL,reminded=NULL WHERE id=?",
      Date.now(),
      id,
    );
    return this.schedule();
  }
  async transition(id, state, admin) {
    if (this.movingProject(id)) reject(409, "Déplacement en cours.");
    const p = this.get(id);
    if (!p.objective) reject(409, "Précisez d’abord l’objectif du projet.");
    if (!admin && state === "running") {
      if (p.state === "paused") reject(409, "Projet en pause. L’administrateur doit le réactiver.");
      await this.activity(id, true);
    } else {
      let approved = p.approved;
      if (admin && state === "approve" && p.state === "review") {
        approved = 1;
        state = "ready";
      } else if (admin && state === "ready" && ["paused", "done"].includes(p.state)) {
        if (p.state === "done") approved = 0;
      } else {
        const pause = state === "paused" && ["ready", "running"].includes(p.state);
        const submit =
          !admin && state === "review" && p.state === "running" && p.mode === "review" && !approved;
        const finish = !admin && state === "done" && p.state === "running";
        if (!pause && !submit && !finish) reject(409, "Transition impossible.");
        if (
          (finish || submit) &&
          this.sql
            .exec("SELECT 1 FROM jobs WHERE project=? AND state IN ('queued','running') LIMIT 1", id)
            .toArray().length
        )
          reject(409, "Attendez la livraison ou annulez les demandes de production restantes.");
        if (finish && p.mode === "review" && !approved) reject(409, "Validation finale requise.");
      }
      if (state === "done") this.notice(id, "done", "Cerveau a terminé le projet.");
      else if (state === "paused")
        this.notice(id, "pause", (admin ? "L’utilisateur" : "Cerveau") + " a mis le projet en pause.");
      else if (state === "review") this.notice(id, "review", "Cerveau attend la validation finale.");
      else if (p.state === "review")
        this.notice(id, "done", "L’utilisateur a autorisé la finalisation.");
      else this.readyNotice(id, p.state);
      this.sql.exec("UPDATE brain_work SET waiting=NULL,resumed=NULL,reason=NULL WHERE project=?", id);
      this.sql.exec("DELETE FROM brain_sessions WHERE project=?", id);
      this.sql.exec(
        "UPDATE projects SET state=?,approved=?,alert=NULL,reminded=NULL WHERE id=?",
        state,
        approved,
        id,
      );
      await this.schedule();
    }
    return json(this.info(id, admin));
  }
  notes(id) {
    return this.sql
      .exec(
        "SELECT name,edited,length(CAST(text AS BLOB)) AS size FROM notes WHERE project=? ORDER BY edited DESC",
        id,
      )
      .toArray();
  }
  checkpoint(id) {
    const [note] = this.sql.exec(
      "SELECT name,text,edited FROM notes WHERE project=? AND name='REPRISE.md'",
      id,
    );
    return note ?? null;
  }
  note(id, name, text) {
    if (name === null && text === undefined) return json({ items: this.notes(id) });
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,70}\.md$/.test(name))
      reject(400, "Nom de fichier Markdown invalide.");
    if (text !== undefined) {
      const content = required(text, 64000, "Contenu de la note");
      const delta = new TextEncoder().encode(content).length;
      this.storage.transactionSync(() => {
        const [old] = this.sql.exec(
          "SELECT length(CAST(text AS BLOB)) AS size FROM notes WHERE project=? AND name=?",
          id,
          name,
        );
        const cost = delta - (old ? old.size : -512);
        if (this.sql.exec("SELECT bytes FROM usage WHERE id=1").one().bytes + cost > 256 * 1024 * 1024)
          reject(507, "Quota du salon atteint.");
        this.sql.exec("INSERT OR REPLACE INTO notes VALUES(?,?,?,?)", id, name, content, Date.now());
        this.sql.exec("UPDATE usage SET bytes=bytes+? WHERE id=1", cost);
      });
    }
    const [note] = this.sql.exec(
      "SELECT name,text,edited FROM notes WHERE project=? AND name=?",
      id,
      name,
    );
    if (!note) reject(404, "Note introuvable.");
    return json(note);
  }
  async brainStart(id) {
    const p = this.get(id);
    // Le premier contact accélère la veille sans verrouiller les réglages ni lancer
    // le suivi du silence avant que Cerveau ne confirme la prise en charge.
    if (p.state === "ready" && p.objective)
      this.sql.exec("INSERT OR REPLACE INTO brain_sessions VALUES(?,?,1)", id, Date.now());
    else if (p.state === "running" && p.alert) await this.activity(id, true);
  }
  brainContact(p, now = Date.now()) {
    const running = p.state === "running";
    const work = running ? this.work(p.id) : null;
    const since = disconnectedSince(p, work);
    const disconnected = since !== null;
    const seconds = (time) => (time == null ? null : Math.max(0, Math.floor((now - time) / 1000)));
    let status = p.state;
    if (p.state === "ready") {
      const [session] = this.sql.exec("SELECT started FROM brain_sessions WHERE project=?", p.id);
      if (session && now - session.started <= idle) status = "starting";
    }
    if (running) status = disconnected ? "disconnected" : work?.waitFor.length ? "waiting" : "active";
    return {
      status,
      disconnected,
      lastActivityAt: p.last,
      silentSeconds: seconds(p.last),
      disconnectedSince: since,
      disconnectedSeconds: seconds(since),
    };
  }
  async watch(id, available, role = "B") {
    this.expire();
    const p = this.get(id);
    const jobs = new Jobs(this.sql, id, role);
    const now = Date.now();
    const brain = this.brainContact(p, now);
    const pollSeconds = watchInterval(brain, now);
    const nextPollAt = now + pollSeconds * 1000;
    const deadline = nextPollAt + watchGrace;
    if (jobs.stopped())
      return json({ project: id, stop: true, items: [], jobs: [], more: false, reminder: null, brain });
    const [previous] = this.sql.exec(
      "SELECT deadline FROM watch_deadlines WHERE project=? AND role=?",
      id,
      role,
    );
    if (previous?.deadline === null) this.notice(id, "online", names[role] + " a repris contact.");
    else if ((role === "C" ? p.twin : p.muse) === null)
      this.notice(id, "online", names[role] + " est en veille.");
    this.sql.exec(
      "INSERT OR REPLACE INTO watch_deadlines(project,role,deadline) VALUES(?,?,?)",
      id,
      role,
      deadline,
    );
    this.sql.exec(
      role === "C" ? "UPDATE projects SET twin=? WHERE id=?" : "UPDATE projects SET muse=? WHERE id=?",
      now,
      id,
    );
    // Une alarme déjà programmée réévaluera la nouvelle échéance au réveil.
    if (previous?.deadline == null || deadline < previous.deadline) await this.schedule();
    const items = this.sql
      .exec(
        `SELECT id,agent,time,text,name,size,batch,mentions,question,reply,attachments,reactions,reactionVersion FROM events
         WHERE project=? AND id>? AND ${forProducer} ORDER BY id LIMIT 51`,
        id,
        role === "C" ? p.twinSeen : p.seen,
        role,
        role,
        role,
      )
      .toArray();
    this.delivered(id, role, items.slice(0, 50));
    return json({
      project: id,
      state: p.state,
      brain,
      stop: false,
      pollSeconds,
      nextPollAt,
      mode: p.mode,
      jobs: jobs.active(),
      items: items.slice(0, 50).map((item) => addressedTo(item, role)),
      more: items.length > 50,
      reminder:
        available && p.alert && !p.reminded
          ? {
              incident: p.alert,
              message: "Cerveau ne répond plus. Vérifiez sa session et relancez-le pour reprendre « " + p.title + " ».",
            }
          : null,
    });
  }
  acknowledge(id, event, role = "B") {
    if (role === "A") {
      if (!Number.isSafeInteger(event)) reject(400, "Identifiant incorrect.");
      const [target] = this.sql.exec("SELECT agent FROM events WHERE id=? AND project=?", event, id);
      if (!target || target.agent === "system") reject(400, "Message inconnu.");
      if (target.agent === role) reject(403, "Vous êtes l’auteur du message.");
      const [row] = this.sql.exec(
        "UPDATE read_positions SET confirmed=max(confirmed,?) WHERE project=? AND role='A' AND received>=? RETURNING confirmed",
        event,
        id,
        event,
      );
      if (!row) reject(400, "Consultez le message avant de confirmer sa lecture.");
      return json({ seen: row.confirmed });
    }
    if (
      !Number.isSafeInteger(event) ||
      !this.sql
        .exec(
          `SELECT 1 FROM events WHERE id=? AND project=? AND ${forProducer}`,
          event,
          id,
          role,
          role,
          role,
        )
        .toArray().length
    )
      reject(400, "Événement inconnu dans vos missions.");
    const field = role === "C" ? "twinSeen" : "seen";
    this.sql.exec(`UPDATE projects SET ${field}=max(${field},?) WHERE id=?`, event, id);
    return json({ seen: this.get(id)[field] });
  }
  remind(id, incident, available) {
    const p = this.get(id);
    if (!available || !p.alert || p.alert !== incident || p.reminded)
      reject(409, "Alerte indisponible ou déjà transmise.");
    this.sql.exec("UPDATE projects SET reminded=? WHERE id=?", Date.now(), id);
    return json({ sent: true, channel: "dashboard" });
  }
  sharedBucket(id, bucket) {
    if (this.sql.exec("SELECT 1 FROM git_moves WHERE bucket=? LIMIT 1", bucket).toArray().length)
      return true;
    if (
      this.sql
        .exec("SELECT 1 FROM history_imports WHERE bucket=? AND expires>? LIMIT 1", bucket, Date.now())
        .toArray().length
    )
      return true;
    return !!this.sql
      .exec("SELECT 1 FROM projects WHERE bucket=? AND id<>? LIMIT 1", bucket, id)
      .toArray().length;
  }
  wide(id) {
    return !!this.sql.exec("SELECT 1 FROM bucket_access WHERE project=?",id).toArray().length;
  }
  async brainAccess(id, check) {
    const p = this.get(id);
    if (!p.bucket) return null;
    if (github(p.bucket))
      return {
        shared: true,
        native: null,
        projectPrefix: p.folder + "/",
        keyPrefix: p.folder + "/",
        root: "/api/bucket",
        project: "/api/storage",
        capabilities: ["listFiles", "readFiles", "writeFiles"],
      };
    if (!this.wide(id) || this.sharedBucket(id,p.bucket))
      return { shared:true, keyPrefix:p.folder+"/", projectPrefix:p.folder+"/",native:null,
        root:"/api/bucket", project:"/api/storage",capabilities:["listFiles","readFiles","writeFiles"] };
    const config = await this.connection(p);
    check();
    const { access } = await connectB2(this.env, { ...config, sessions: null });
    check();
    // Même la première conversation doit perdre l’accès global dès le partage.
    if (!this.wide(id) || this.sharedBucket(id, p.bucket)) {
      return {
        ...access,
        shared: true,
        keyPrefix: access.projectPrefix,
        native: null,
        capabilities: ["listFiles", "readFiles", "writeFiles"],
      };
    }
    return access;
  }
  async files(id, request, url, check, wholeBucket = false, preview = null) {
    const p = this.get(id);
    const raw = url.searchParams.get("path");
    const path = wholeBucket && raw?.startsWith(p.folder+"/") ? raw.slice(p.folder.length+1) : raw;
    const source = this.locations.source(p,url.searchParams.get("source") ??
      (wholeBucket && !github(p.bucket) ? "b2" : null), path, request.method === "POST", Number(request.headers.get("content-length")));
    const transfer = async () => {
      const response = await this.transfer(id, request, url, check, wholeBucket, preview, source);
      if (request.method === "POST" && response.ok && (!wholeBucket || raw.startsWith(p.folder+"/"))) {
        if (source==="github") {
          if(request.verifiedParts?.length>1)
            this.sql.exec("INSERT OR REPLACE INTO split_files VALUES(?,?,?)",id,path,request.verifiedParts.length);
          else this.sql.exec("DELETE FROM split_files WHERE project=? AND path=?",id,path);
        }
        this.locations.mark(id,source,path,{edited:Date.now(),size:Number(request.headers.get("content-length"))});
        if (hybrid(this.sql,id)) return json({...(await response.json()),source},201);
      }
      return response;
    };
    if (request.method !== "POST") return transfer();
    if (this.movingProject(id) || this.locations.sorting.has(id)) reject(409, "Déplacement en cours. Réessayez après le transfert.");
    this.writers.set(id, (this.writers.get(id) || 0) + 1);
    let release, slot;
    try {
      // Des livraisons simultanées de Muse et Twin doivent partir de la dernière
      // révision du projet. Les autres projets et les lectures restent indépendants.
      if (source === "github") {
        const previous = this.gitQueue.get(id);
        slot = new Promise((resolve) => {
          release = resolve;
        });
        this.gitQueue.set(id, slot);
        if (previous) await previous;
      }
      check();
      return await transfer();
    } finally {
      release?.();
      if (this.gitQueue.get(id) === slot) this.gitQueue.delete(id);
      const n = this.writers.get(id) - 1;
      if (n) this.writers.set(id, n);
      else this.writers.delete(id);
    }
  }
  async transfer(id, request, url, check, wholeBucket, preview, source) {
    const p = this.get(id);
    if (!p.bucket) reject(409, "Aucun stockage distant lié à cette conversation.");
    const config = await this.locations.config(p,source);
    check();
    if (source === "github") {
      const path = url.searchParams.get("path");
      if (!path)
        config.dates = new Map(
          this.sql
            .exec("SELECT path,edited FROM git_dates WHERE project=?", id)
            .toArray()
            .map((r) => [r.path, r.edited]),
        );
      const response = await remote(this.env, config, request, url, check, wholeBucket, preview);
      if (request.method === "POST")
        this.sql.exec(
          "INSERT OR REPLACE INTO git_dates VALUES(?,?,?)",
          id,
          wholeBucket ? path.slice(p.folder.length + 1) : path,
          Date.now(),
        );
      return response;
    }
    if (!wholeBucket) return remote(this.env, config, request, url, check, false, preview);
    const shared = !this.wide(id) || this.sharedBucket(id, p.bucket);
    // Une seconde conversation peut être créée pendant une requête réseau.
    const guard = () => {
      check();
      if (!shared && (!this.wide(id) || this.sharedBucket(id, p.bucket)))
        reject(409, "Le bucket vient d’être partagé. Réessayez depuis le dossier du projet.");
    };
    return remote(this.env, { ...config, shared }, request, url, guard, true, preview);
  }
}
