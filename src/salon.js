import { assemble } from "./assembly.js";
import { Uploads, temporary } from "./uploads.js";
import { hybrid } from "./locations.js";
import { checkDeployKey } from "./ssh-check.js";
import { currentGrant, grantKey, prepareKey, readKey, replaceKey, requireKey } from "./deploy.js";
import { moveStatus, pauseMove } from "./move.js";
import { branchName } from "./github.js";
import { previewLocal, validate as validMedia } from "./media.js";
import { mediaFamily, previewType } from "./ui/formats.js";
import { configureGithub, githubSettings } from "./github-access.js";
import { Jobs } from "./jobs.js";
import { agentGuide } from "./guide.js";
import { DurableObject } from "cloudflare:workers";

import { fileSearch, relativePath } from "./storage.js";
import { excerpt, handles, reactions, recipients } from "./ui/mentions.js";
import { Projects, migrate, addressedTo } from "./projects.js";
import { historyPage } from "./history.js";
import { Questions } from "./questions.js";
import { seal, unseal } from "./tokens.js";

const MiB = 1024 * 1024;
// Protection du corps JSON complet, indépendante du nombre de caractères de l’objectif.
const projectRequestBytes = 2 * MiB;
const TTL = 12 * 3600;
const cookie = "__Host-salon";
const agents = ["A", "B", "C"];
const json = (data, status = 200, headers) => Response.json(data, { status, headers });

function fail(status, error) {
  throw json({ error }, status);
}

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function digest(value) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

function sessionHeader(value, age) {
  return {
    "Set-Cookie": cookie + "=" + value + "; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=" + age,
  };
}

// Limite aussi les flux HTTP sans Content-Length.
async function readBytes(request, max) {
  if (+request.headers.get("content-length") > max) fail(413, "Corps trop volumineux");
  if (!request.body) fail(400, "Corps vide");
  let size = 0;
  const chunks = [];
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size > max) fail(413, "Corps trop volumineux");
    chunks.push(chunk);
  }
  if (!size) fail(400, "Corps vide");
  return new Blob(chunks).arrayBuffer();
}

async function parse(request, max = 4096) {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    fail(415, "Envoyez du JSON");
  }
  const bytes = await readBytes(request, max);
  try {
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    /* réponse commune */
  }
  fail(400, "Objet JSON invalide");
}

function cursor(params, key) {
  const value = params.get(key);
  if (value === null) return null;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value)) fail(400, "Curseur invalide");
  return +value;
}

function validateName(name) {
  if (
    !name ||
    name.length > 150 ||
    /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
    /^\.{1,2}$/.test(name)
  )
    fail(400, "Nom de fichier invalide (150 caractères maximum).");
}

// Le producteur remet un média au fil sans choisir de chemin B2.
function validateMedia(name, bytes) {
  if (!validMedia(previewType(name), new Uint8Array(bytes)))
    fail(415, "Envoyez un fichier audio, image ou vidéo reconnu.");
}

async function mediaStream(request, name) {
  const [sample, body] = request.body.tee();
  const reader = sample.getReader();
  const header = new Uint8Array(64);
  try {
    let n = 0;
    while (n < header.length) {
      const { value, done } = await reader.read();
      if (done) break;
      const bytes = value.subarray(0, header.length - n);
      header.set(bytes, n);
      n += bytes.length;
    }
    validateMedia(name, header.subarray(0, n));
    return body;
  } catch (e) {
    // Finir la lecture du flux borné pour que le client reçoive bien le 415.
    reader.cancel().catch(() => {});
    await body.pipeTo(new WritableStream()).catch(() => {});
    throw e;
  } finally {
    reader.cancel().catch(() => {});
  }
}

// Petites pièces jointes dans SQLite, références B2 relatives au dossier de la conversation.
async function adminMessage(request, hasBucket, answer = null) {
  let text,
    replyTo,
    references = [],
    files = [];
  if (request.headers.get("content-type")?.startsWith("multipart/form-data;")) {
    const bytes = await readBytes(request, 5 * MiB + 128 * 1024);
    try {
      const form = await new Response(bytes, {
        headers: {
          "Content-Type": request.headers.get("content-type"),
        },
      }).formData();
      text = form.get("text") ?? "";
      replyTo = form.get("replyTo");
      if (answer && form.has("selected")) answer.selected = Number(form.get("selected"));
      files = form.getAll("file");
      references = JSON.parse(form.get("storage") ?? "[]");
    } catch {
      fail(400, "Formulaire de message invalide.");
    }
  } else {
    const body = await parse(request, 128 * 1024);
    text = body.text ?? "";
    replyTo = body.replyTo;
    references = body.storage ?? [];
  }
  if (typeof text !== "string" || text.length > 8000) fail(400, "Message limité à 8 000 caractères.");
  if (!Array.isArray(references) || files.length + references.length > 5)
    fail(400, "Cinq pièces jointes maximum par message.");
  if (!answer && !text.trim() && !files.length && !references.length)
    fail(400, "Écrivez un message ou ajoutez un fichier.");
  if (references.length && !hasBucket) fail(409, "Aucun bucket B2 lié à cette conversation.");
  const parts = [];
  for (const file of files) {
    if (!(file instanceof File) || !file.size) fail(400, "Fichier vide ou invalide.");
    if (file.size > MiB) fail(413, "Utilisez le bucket B2 pour les fichiers de plus de 1 Mio.");
    const name = file.name.trim();
    validateName(name);
    parts.push({ name, size: file.size, bytes: await file.arrayBuffer() });
  }
  for (const ref of references) {
    const path = relativePath(ref?.path);
    if (!Number.isSafeInteger(ref.size) || ref.size < 0) fail(400, "Taille B2 invalide.");
    parts.push({ name: path.split("/").at(-1), size: ref.size, path, source: ref.source });
  }
  if (!parts.length) parts.push({});
  parts[0].text = text.trim() || null;
  parts[0].replyTo = replyTo;
  return parts;
}

export class Salon extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.temporary = ctx.id.name?.startsWith("upload:") ??
      !!ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='upload_blocks'").toArray().length;
    if (this.temporary) return;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, hash BLOB, created INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (hash BLOB PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (origin BLOB PRIMARY KEY, until INTEGER, count INTEGER);
      CREATE INDEX IF NOT EXISTS attempt_expiry ON attempts(until);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, time INTEGER NOT NULL,
        text TEXT, name TEXT, size INTEGER
      );
      CREATE TABLE IF NOT EXISTS flow_credits (
        event INTEGER PRIMARY KEY, project INTEGER NOT NULL, reason TEXT NOT NULL,
        remaining REAL, job INTEGER
      );
      CREATE INDEX IF NOT EXISTS flow_by_project ON flow_credits(project, event);
      CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY, data BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY, bytes INTEGER NOT NULL);
      INSERT OR IGNORE INTO usage VALUES (1, 0);
    `);
    Questions.migrate(this.sql);
    migrate(ctx.storage);
    this.projects = new Projects(ctx, env);
    this.uploads = new Uploads(ctx, this.projects);
  }
  async alarm() {
    if (this.temporary) return this.ctx.storage.deleteAll();
    this.projects.expire();
    await this.projects.advanceMove();
    await this.projects.schedule();
  }

  sessionHash(key) {
    return digest(JSON.stringify([key, this.env.ADMIN_USERNAME, this.env.ADMIN_PASSWORD]));
  }

  async login(request) {
    const { username, password } = await parse(request);
    if (typeof username !== "string" || typeof password !== "string") fail(400, "Identifiants requis");
    const [ip, expected, actual] = await Promise.all([
      digest(request.headers.get("CF-Connecting-IP") || "local"),
      digest(JSON.stringify([this.env.ADMIN_USERNAME, this.env.ADMIN_PASSWORD])),
      digest(JSON.stringify([username, password])),
    ]);
    const now = Date.now();
    this.sql.exec("DELETE FROM attempts WHERE until <= ?", now);
    const [attempt] = this.sql.exec("SELECT count FROM attempts WHERE origin=?", ip);
    if (attempt?.count >= 8) fail(429, "Trop de tentatives. Réessayez dans 5 minutes.");
    if (!crypto.subtle.timingSafeEqual(expected, actual)) {
      this.sql.exec(
        "INSERT INTO attempts VALUES (?, ?, 1) ON CONFLICT(origin) DO UPDATE SET count=count+1",
        ip,
        now + 300000,
      );
      fail(401, "Identifiants incorrects");
    }
    const key = randomKey();
    const hash = await this.sessionHash(key);
    this.sql.exec("DELETE FROM attempts WHERE origin=?", ip);
    this.sql.exec("DELETE FROM sessions WHERE expires <= ?", now);
    this.sql.exec("INSERT INTO sessions VALUES (?, ?)", hash, now + TTL * 1000);
    return json({ ok: true }, 200, sessionHeader(key, TTL));
  }

  async admin(request, path, url) {
    const method = request.method;
    if (
      method !== "GET" &&
      (request.headers.get("Origin") !== url.origin || request.headers.get("X-Salon") !== "dashboard")
    )
      fail(403, "Origine refusée");
    if (path === "/admin/login" && method === "POST") return this.login(request);
    const key = request.headers
      .get("Cookie")
      ?.match(/(?:^|;\s*)__Host-salon=([a-f0-9]{64})(?:;|$)/)?.[1];
    if (!key) fail(401, "Connexion requise");
    const hash = await this.sessionHash(key);
    const requireSession = () => {
      if (
        !this.sql.exec("SELECT 1 FROM sessions WHERE hash=? AND expires>?", hash, Date.now()).toArray()
          .length
      )
        fail(401, "Session expirée");
    };
    requireSession();
    const id = cursor(url.searchParams, "project") ?? 1;
    this.projects.get(id);
    const questions = new Questions(this.ctx.storage, id);
    if (path === "/admin/guide" && method === "GET") {
      const role = url.searchParams.get("role");
      if (!agents.includes(role)) fail(400, "Agent inconnu.");
      return json({ guide: agentGuide(role, this.projects.info(id)) });
    }
    if (path === "/admin/history" && method === "GET")
      return historyPage(this.sql, id, cursor(url.searchParams, "before"));
    if (path === "/admin/projects/import" && method === "POST") {
      const data = await parse(request);
      requireSession();
      return this.projects.continueImport(id, data, requireSession);
    }
    if (path === "/admin/projects" && method === "POST") {
      const data = await parse(request, projectRequestBytes);
      requireSession();
      return this.projects.save(data, null, requireSession, id);
    }
    if (path === "/admin/project/objective" && method === "POST") {
      // L’éditeur transmet aussi la version précédente pour détecter les modifications concurrentes.
      const data = await parse(request, 2 * projectRequestBytes);
      requireSession();
      return this.projects.updateObjective(id, data);
    }
    if (path === "/admin/project" && method === "POST") {
      const data = await parse(request, projectRequestBytes);
      requireSession();
      return this.projects.save(data, id, requireSession);
    }
    const setWatch = (role, stop) => this.projects.setWatch(id, role, stop);
    if (["/admin/muse", "/admin/twin"].includes(path) && method === "POST") {
      const { stop } = await parse(request);
      requireSession();
      await setWatch(path === "/admin/twin" ? "C" : "B", stop);
      return json(this.projects.info(id, true));
    }
    if (path === "/admin/state" && method === "POST") {
      const data = await parse(request);
      requireSession();
      return this.projects.transition(id, data.state, true);
    }
    if (path === "/admin/notes" && method === "GET")
      return this.projects.note(id, url.searchParams.get("name"));
    if (path === "/admin/github/ssh-test" && method === "POST") {
      const data = await parse(request);
      requireSession();
      const result = await checkDeployKey(this.env, this.sql, data, requireSession);
      const project = this.projects.info(id, true);
      const sameRepo = project.githubRepo?.toLowerCase() === data.repo.toLowerCase();
      const authorized = sameRepo && !!project.ssh;
      const enabled = this.sql.exec(
        "SELECT substr(id,-1) AS role FROM agents WHERE project=? AND hash IS NOT NULL", id,
      ).toArray().map(row => row.role);
      const jobs = new Jobs(this.sql, id);
      const access = agents.filter(role => role !== "C" || jobs.twinEnabled()).map(role => ({
        role, status: !enabled.includes(role) ? "token" :
          role !== "A" && jobs.stopped(role) ? "stopped" : authorized ? "ready" : "locked",
      }));
      return json({ ...result, access, sameRepo, authorized });
    }
    if (path === "/admin/github/agents" && method === "POST") {
      const data = await parse(request, 32768);
      requireSession();
      return this.configureAgents(id, data, requireSession);
    }
    if (path === "/admin/github") {
      if (method === "GET") return json(githubSettings(this.env, this.sql));
      if (method !== "POST") fail(405, "Méthode refusée");
      const data = await parse(request, 32768);
      requireSession();
      return json(await configureGithub(this.env, this.sql, data, requireSession));
    }
    if (path === "/admin/storage/upload" && method === "GET")
      return json({items:this.uploads.pending(id)});
    if (path === "/admin/storage/upload" && method === "POST") {
      if (url.searchParams.has("ticket"))
        return this.uploads.handle(id, hash, url, requireSession, (max) => readBytes(request, max));
      const data = await parse(request, 49152);
      requireSession();
      return this.uploads.start(id, hash, data);
    }
    if (path === "/admin/storage/index" && method === "GET")
      return this.projects.locations.list(id,url,requireSession);
    if (path === "/admin/storage/meta" && method === "GET")
      return this.projects.locations.details(id,url,requireSession);
    if (path === "/admin/storage/scope" && method === "POST") {
      const data = await parse(request);
      requireSession();
      const p = this.projects.info(id,true);
      if (data.allow === true) {
        if (p.storage !== "b2" || data.folder !== p.folder || data.confirm !== true ||
            this.projects.sharedBucket(id,p.bucket)) fail(403,"Accès étendu non autorisé.");
        this.sql.exec("INSERT OR IGNORE INTO bucket_access VALUES(?)",id);
      } else this.sql.exec("DELETE FROM bucket_access WHERE project=?",id);
      return json(this.projects.info(id,true));
    }
    if (path === "/admin/storage/sort" && method === "POST") {
      const data = await parse(request, 16384);
      requireSession();
      const mixed = hybrid(this.sql,id);
      if (!mixed) fail(409,"Activez les deux stockages dans Paramètres.");
      if (data.action === "cancel") {
        this.sql.exec("UPDATE hybrid SET request=NULL WHERE project=?",id);
        return json(this.projects.info(id,true));
      }
      if (mixed.request || data.confirm !== true || typeof data.instructions !== "string" ||
          !data.instructions.trim() || data.instructions.length > 2000) fail(400,"Précisez le tri demandé à Cerveau.");
      if (!this.sql.exec("SELECT 1 FROM agents WHERE project=? AND substr(id,-1)='A' AND hash IS NOT NULL",id).toArray().length)
        fail(409,"Créez le token de Cerveau pour demander un tri.");
      const text = handles.A + " Trie les fichiers de ce projet. Lis GET /api/guide?topic=storage. Utilise uniquement cette demande de tri.\n" + data.instructions.trim();
      this.publish(id,"admin",[{text}],event=>this.sql.exec("UPDATE hybrid SET request=? WHERE project=?",event,id));
      await this.projects.wake(id,"admin");
      return json(this.projects.info(id,true));
    }
    if (path === "/admin/storage/move" && method === "POST") {
      const data = await parse(request);
      requireSession();
      if (hybrid(this.sql,id)) fail(409,"Utilisez le tri pour un projet mixte.");
      if (data.action === "pause" || data.action === "resume") {
        const result = pauseMove(this.projects, id, data);
        await this.projects.schedule();
        return result;
      }
      if (data.action === "next") {
        const move = moveStatus(this.sql, id);
        if (move?.background && !move.paused && (data.moveId === undefined || move.moveId === data.moveId))
          return json(move, 202);
      }
      if (data.action === "start" && currentGrant(this.sql, id)?.executor)
        fail(409, "Retirez la demande confiée aux IA avant un nouveau déplacement manuel.");
      const result = await this.projects.move(id, data, requireSession);
      await this.projects.schedule();
      return result;
    }
    if (path === "/admin/storage/test" && method === "POST") {
      const data = await parse(request);
      requireSession();
      const current = data.existing === true ? id : null;
      const { bucket } = await this.projects.prepareStorage(data, current, requireSession, {
        test: true,
        sourceId: id,
      });
      requireSession();
      return json(
        this.projects.sharedBucket(current ?? 0, bucket) ? { ok: true, shared: true } : { ok: true },
      );
    }
    if (path === "/admin/reactions" && method === "POST") {
      const data = await parse(request);
      requireSession();
      return this.react(id, "admin", data);
    }
    if (path === "/admin/messages" && method === "POST") {
      const parts = await adminMessage(request, !!this.projects.get(id).bucket);
      await this.projects.checkLinks(id, "admin", parts[0].text, requireSession);
      requireSession();
      const cmd =
        parts.length === 1 && !parts[0].name && parts[0].replyTo == null
          ? parts[0].text?.toLowerCase()
          : "";
      const control = /^\/(muse|twin) (stop|start)$/.exec(cmd);
      if (control) {
        const stop = control[2] === "stop";
        const twin = control[1] === "twin";
        await setWatch(twin ? "C" : "B", stop);
        return json({ items: [], [twin ? "twinStopped" : "watchStopped"]: stop }, 201);
      }
      requireKey(this.sql, this.projects.get(id));
      const items = this.publish(id, "admin", parts);
      if (!items[0].mentions.length || items[0].mentions.includes("A"))
        await this.projects.wake(id, "admin");
      return json({ items }, 201);
    }
    if (path === "/admin/storage" && method === "GET" && url.searchParams.has("preview")) {
      const type = previewType(relativePath(url.searchParams.get("path")));
      if (!type) fail(415, "Aperçu indisponible.");
      return this.projects.files(id, request, url, requireSession, false, type);
    }
    if (path === "/admin/storage" && (method === "GET" || method === "POST"))
      return this.projects.files(id, request, url, requireSession);
    if (path === "/admin/status" && method === "POST") {
      const body = await parse(request);
      requireSession();
      return questions.update(body.mode);
    }
    if (path === "/admin/questions" && method === "GET") return questions.list(url.searchParams);
    const reply = path.match(/^\/admin\/questions\/(\d+)\/answer$/);
    if (reply && method === "POST") {
      const multipart = request.headers.get("content-type")?.startsWith("multipart/form-data;");
      const data = multipart ? {} : await parse(request, 32768);
      const parts = multipart ? await adminMessage(request, !!this.projects.get(id).bucket, data) : [{}];
      if (multipart) data.text = parts[0].text ?? "";
      await this.projects.checkLinks(id, "admin", data.text, requireSession);
      requireSession();
      requireKey(this.sql, this.projects.get(id));
      const result = questions.answer(+reply[1], data, !!parts[0].name, (message) => {
        Object.assign(parts[0], message);
        return this.publish(id, "admin", parts);
      });
      if (result.shared && (result.agent === "A" || recipients(result.answer.text).includes("A")))
        await this.projects.wake(id, "admin");
      return json(result);
    }
    const preview = path.match(/^\/admin\/images\/(\d+)$/);
    if (preview && method === "GET") return questions.image(+preview[1], true);
    if (path === "/admin/logout" && method === "POST") {
      this.sql.exec("DELETE FROM sessions WHERE hash=?", hash);
      return json({ ok: true }, 200, sessionHeader("", 0));
    }
    const tokenRoute = path.match(/^\/admin\/tokens\/([ABC])$/);
    const keyId = tokenRoute && (id === 1 ? "" : id + ":") + tokenRoute[1];
    if (tokenRoute && method === "GET") {
      if (request.headers.get("X-Salon") !== "dashboard") fail(403, "Accès réservé au tableau de bord.");
      const [row] = this.sql.exec("SELECT hash,sealed FROM agents WHERE id=? AND project=?", keyId, id);
      if (!row) fail(404, "Token révoqué ou absent.");
      if (!row.sealed) fail(409, "En attente de la prochaine connexion de l’agent.");
      const token = await unseal(this.env, id, tokenRoute[1], row.sealed);
      const fingerprint = await digest(token);
      requireSession();
      if (
        !crypto.subtle.timingSafeEqual(row.hash, fingerprint) ||
        !this.sql.exec("SELECT 1 FROM agents WHERE id=? AND hash=?", keyId, fingerprint).toArray().length
      )
        fail(409, "Ce token a changé. Actualisez la page.");
      return json({ token });
    }
    if (tokenRoute && method === "POST") {
      const token = "ia_" + randomKey();
      const fingerprint = await digest(token);
      const sealed = await seal(this.env, id, tokenRoute[1], token);
      const created = Date.now();
      requireSession();
      this.sql.exec(
        "INSERT OR REPLACE INTO agents(id,hash,created,project,sealed) VALUES (?, ?, ?, ?, ?)",
        keyId,
        fingerprint,
        created,
        id,
        sealed,
      );
      return json({ token, created }, 201);
    }
    if (tokenRoute && method === "DELETE") {
      await this.projects.revoke(id, tokenRoute[1], keyId);
      return json({ ok: true });
    }
    if (path === "/admin/file-list" && method === "GET") {
      const before = cursor(url.searchParams, "cursor") ?? Number.MAX_SAFE_INTEGER;
      const match = fileSearch(url.searchParams.get("q"));
      const who = url.searchParams.get("who");
      const rows = this.sql
        .exec(
          `SELECT id,agent,time AS edited,name,size,path,mentions,text,(SELECT source FROM file_sources WHERE event=events.id) AS source FROM events
         WHERE project=? AND name IS NOT NULL AND id<? ORDER BY id DESC LIMIT 101`,
          id,
          before,
        )
        .toArray();
      const next = rows.length > 100 ? rows[99].id : null;
      const items = rows
        .slice(0, 100)
        .map((row) => addressedTo(row, "admin"))
        .filter((f) => !who || (who === "mentioned" ? f.mentioned : f.agent === who))
        .filter((f) => !match || match([f.name, f.path, f.text].join(" ")));
      return json({ items, next });
    }
    if (path === "/admin/work-history" && method === "GET")
      return json(this.projects.workHistory(id, cursor(url.searchParams, "before")));
    if (path === "/admin/generations" && method === "GET")
      return json(new Jobs(this.sql, id).history(cursor(url.searchParams, "before")));
    if (path === "/admin/events" && method === "GET") {
      this.projects.expire();
      const active = this.sql
        .exec(
          "SELECT substr(id,-1) AS id, created, sealed IS NOT NULL AS saved FROM agents WHERE project=?",
          id,
        )
        .toArray();
      const feed = this.list(url.searchParams, id);
      questions.addPreviews(feed.items);
      return json({
        ...feed,
        serverTime: Date.now(),
        reads: this.projects.reads(id),
        generationTotals: new Jobs(this.sql, id).totals(),
        github: githubSettings(this.env, this.sql),
        project: { ...this.projects.info(id, true), flowCredits: this.flowCredits(id) },
        projects: this.projects.list(),
        inbox: questions.summary(),
        agents: agents.map((id) => ({
          id,
          created: active.find((a) => a.id === id)?.created ?? null,
          saved: !!active.find((a) => a.id === id)?.saved,
        })),
      });
    }
    return this.download(request, path, id, requireSession);
  }

  flowCredits(project) {
    const [report] = this.sql.exec(
      `SELECT c.event, e.time, c.reason, c.remaining, c.job FROM flow_credits c
       JOIN events e ON e.id=c.event WHERE c.project=? AND e.imported IS NULL ORDER BY c.event DESC LIMIT 1`,
      project,
    );
    return report ?? null;
  }

  reportFlow(project, jobs, { reason, remaining, videoRemaining, job = null }) {
    const validBalance = (value) =>
      value === null || (Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER);
    if (
      !["start", "generation"].includes(reason) ||
      !validBalance(remaining) ||
      (videoRemaining !== undefined && (reason !== "start" || !validBalance(videoRemaining)))
    )
      fail(400, "Indiquez start ou generation et un solde positif, nul ou indisponible (null).");
    let label = reason === "start" ? "Début de discussion" : "Après génération audio";
    if (job !== null) {
      if (reason !== "generation" || !Number.isSafeInteger(job) || job < 1)
        fail(400, "Identifiant de génération invalide.");
      const task = jobs.get(job);
      if (mediaFamily(task.kind) !== "audio" || task.state === "queued")
        fail(409, "Cette demande ne correspond pas à une génération audio lancée par Muse.");
      label += " · " + task.ref;
    }
    const balance = (value) => value === null ? "Solde indisponible" : value + " crédits restants";
    // Le fil privé réunit les deux soldes. Le suivi numérique reste celui de Flow Music.
    let text = "[Google Flow Music] " + label + " · " + balance(remaining);
    if (videoRemaining !== undefined) text += "\n[Google Flow] Vidéo · " + balance(videoRemaining);
    // Le message pour A et le relevé de reprise sont enregistrés ensemble.
    this.publish(project, "B", [{ text }], (event) =>
      this.sql.exec(
        "INSERT INTO flow_credits(event,project,reason,remaining,job) VALUES(?,?,?,?,?)",
        event,
        project,
        reason,
        remaining,
        job,
      ),
    );
    return this.flowCredits(project);
  }

  // Le serveur choisit l’auteur et l’extrait, y compris pour un envoi groupé.
  target(project, role, value) {
    const id = typeof value === "string" && /^#?[1-9]\d*$/.test(value) ? +value.replace("#", "") : value;
    if (!Number.isSafeInteger(id) || id < 1) fail(400, "Numéro de message invalide.");
    const [row] = this.sql.exec(
      `SELECT e.id,e.agent,e.text,e.name,e.attachments,e.reactions,e.reactionVersion,
              EXISTS(SELECT 1 FROM flow_credits WHERE event=e.id) AS credits
       FROM events t JOIN events e ON e.id=coalesce(t.batch,t.id)
       WHERE t.id=? AND t.project=? AND e.project=? AND e.agent<>'system'`,
      id,
      project,
      project,
    );
    if (!row || (role === "C" && row.credits)) fail(404, "Message introuvable dans cette conversation.");
    return row;
  }

  react(project, agent, { event, reaction }) {
    if (reaction !== null && (typeof reaction !== "string" || !Object.hasOwn(reactions, reaction)))
      fail(400, "Réaction inconnue.");
    const row = this.target(project, agent, event);
    const current = JSON.parse(row.reactions || "{}");
    if ((current[agent] ?? null) !== reaction) {
      if (reaction === null) delete current[agent];
      else current[agent] = reaction;
      const { revision } = this.sql
        .exec(
          "SELECT coalesce(max(reactionVersion),0)+1 AS revision FROM events WHERE project=? AND reactionVersion IS NOT NULL",
          project,
        )
        .one();
      this.sql.exec(
        "UPDATE events SET reactions=?,reactionVersion=? WHERE project=? AND id=?",
        JSON.stringify(current),
        revision,
        project,
        row.id,
      );
      row.reactionVersion = revision;
    }
    return json({ id: row.id, reactions: current, reactionVersion: row.reactionVersion ?? 0 });
  }

  // Les réactions aux anciennes lignes se synchronisent indépendamment du curseur de lecture.
  reactionUpdates(params, project, agent) {
    const since = cursor(params, "reactionsAfter");
    const visible =
      agent === "C" ? " AND NOT EXISTS (SELECT 1 FROM flow_credits WHERE event=events.id)" : "";
    if (since === null) {
      const { reactionCursor } = this.sql
        .exec(
          "SELECT coalesce(max(reactionVersion),0) AS reactionCursor FROM events WHERE project=? AND reactionVersion IS NOT NULL" +
            visible,
          project,
        )
        .one();
      return { reactionCursor };
    }
    const changes = this.sql
      .exec(
        "SELECT id,reactions,reactionVersion FROM events WHERE project=? AND reactionVersion>?" +
          visible +
          " ORDER BY reactionVersion LIMIT 100",
        project,
        since,
      )
      .toArray();
    for (const row of changes) row.reactions = JSON.parse(row.reactions);
    return { reactionCursor: changes.at(-1)?.reactionVersion ?? since, reactionUpdates: changes };
  }

  list(params, project, agent = "admin") {
    const mapEvent=row=>{
      if(agent!=="admin" && row.agent==="admin" && row.path && currentGrant(this.sql,project)){
        const [split]=this.sql.exec(`SELECT count FROM split_files WHERE project=? AND path=?
          AND NOT EXISTS (SELECT 1 FROM file_sources WHERE event=? AND source='b2')`,project,row.path,row.id);
        if(split)row.assemble={parts:split.count,folder:this.projects.get(project).folder,command:"node ia.js regrouper "+row.id};
      }
      return addressedTo(row,agent);
    };
    const event = params.get("event");
    if (event !== null) {
      const { id } = this.target(project, agent, event);
      const rows = this.sql
        .exec(
          `SELECT id,agent,time,text,name,size,batch,path,mentions,question,reply,attachments,reactions,reactionVersion,imported
         FROM events WHERE project=? AND id BETWEEN ? AND ? AND coalesce(batch,id)=? ORDER BY id`,
          project,
          id,
          id + 4,
          id,
        )
        .toArray();
      return { items: rows.map(mapEvent), more: false };
    }
    const after = cursor(params, "after");
    const before = cursor(params, "before");
    if (after !== null && before !== null) fail(400, "Un seul curseur à la fois");
    const limit = cursor(params, "limit") ?? 50;
    if (!limit || limit > 100) fail(400, "Limite entre 1 et 100");
    const forward = after !== null;
    const range = forward ? "id > ?" : "id < ?";
    const where =
      agent === "C"
        ? range + " AND NOT EXISTS (SELECT 1 FROM flow_credits WHERE event=events.id)"
        : range;
    const order = forward ? "ASC" : "DESC";
    const items = this.sql
      .exec(
        `SELECT id,agent,time,text,name,size,batch,path,mentions,question,notice,reply,attachments,reactions,reactionVersion,imported FROM events WHERE project=? AND ${where} ORDER BY id ${order} LIMIT ?`,
        project,
        after ?? before ?? Number.MAX_SAFE_INTEGER,
        limit + 1,
      )
      .toArray();
    const more = items.length > limit;
    if (more) items.pop();
    if (!forward) items.reverse();
    for (const item of items) {
      if (item.batch === null) delete item.batch;
      if (item.path === null) delete item.path;
    }
    if (agent !== "admin") this.projects.delivered(project, agent, items);
    return {
      items: items.map(mapEvent),
      more,
      ...this.reactionUpdates(params, project, agent),
    };
  }

  download(request, path, project, check) {
    const preview = path.startsWith("/admin/media/");
    const match = path.match(/^\/(?:api\/files|admin\/(?:media|files))\/(\d+)$/);
    if (match && request.method === "GET" && Number.isSafeInteger(+match[1])) {
      // Un lien file: peut viser une pièce absente de la page actuelle du fil.
      if (path.startsWith("/admin/files/") && new URL(request.url).searchParams.has("metadata")) {
        const [file] = this.sql.exec(
          "SELECT name FROM events WHERE id=? AND project=? AND name IS NOT NULL",
          +match[1],
          project,
        );
        if (!file) fail(404, "Fichier introuvable");
        return json(file);
      }
      const [row] = this.sql.exec(
        "SELECT name,data,path FROM events LEFT JOIN files USING(id) WHERE id=? AND project=? AND name IS NOT NULL",
        +match[1],
        project,
      );
      if (!row) fail(404, "Fichier introuvable");
      const type = preview ? previewType(row.name) : null;
      if (preview && !type) fail(415, "Aperçu indisponible.");
      if (row.path) {
        const url = new URL(request.url);
        url.search = "";
        url.searchParams.set("path", row.path);
        const [ref] = this.sql.exec("SELECT source FROM file_sources WHERE event=?", +match[1]);
        const mixed = hybrid(this.sql,project);
        if (mixed && (ref || mixed.origin)) url.searchParams.set("source",ref?.source ?? mixed.origin);
        return this.projects.files(project, request, url, check, false, type);
      }
      if (preview) return previewLocal(row.data, type, request.headers.get("Range"));
      return new Response(row.data, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition":
            "attachment; filename*=UTF-8''" + encodeURIComponent(row.name).replace(/'/g, "%27"),
        },
      });
    }
    fail(404, "Ressource introuvable");
  }

  async configureAgents(id, data, check) {
    const p = this.projects.info(id, true);
    const fresh = () => {
      check();
      const now = this.projects.info(id, true);
      if (!data.repo || data.repo !== now.githubRepo || data.folder !== now.folder ||
          now.storage !== p.storage || now.bucket !== p.bucket || now.deployRevision !== data.revision || this.projects.movingProject(id))
        fail(409, "Le projet, le transfert ou la clé a changé. Actualisez le projet.");
    };
    fresh();
    if (data.action === "withdraw") {
      this.sql.exec("DELETE FROM github_grants WHERE project=?", id);
      return json(this.projects.info(id, true));
    }
    const move = data.action === "request";
    if (data.confirm !== true || (move ? p.storage !== "b2" : data.action !== "grant" || !["github","both"].includes(p.storage)))
      fail(400, "Confirmez l’accès SSH au dépôt de ce projet.");
    const key = await prepareKey(this.env, data.repo, data.deployKey);
    fresh();
    if (currentGrant(this.sql, id)?.executor) fail(409, "Une demande est déjà en attente.");
    const revision = key?.revision ?? p.deployRevision;
    if (!revision) fail(409, "Ajoutez la clé privée de déploiement des IA pour ce dépôt.");
    const save = event => {
      replaceKey(this.sql, data.repo, key);
      grantKey(this.sql, p, revision, move ? data.agent : null, event);
    };
    if (move) {
      const role = data.agent;
      if (!agents.includes(role) || data.deleteVerifiedSource !== true ||
          !this.sql.exec("SELECT 1 FROM agents WHERE project=? AND substr(id,-1)=? AND hash IS NOT NULL", id, role).toArray().length)
        fail(400, "Choisissez une IA avec token et confirmez la suppression des versions B2 vérifiées.");
      if (role !== "A" && new Jobs(this.sql, id, role).stopped())
        fail(409, "Réactivez la veille de cette IA avant de lui confier le déplacement.");
      const text = handles[role] + " Déplace ce projet de B2 vers GitHub maintenant. " +
        "Lis GET /api/guide?topic=github et vérifie GET /api/github. " +
        "Utilise la demande autorisée, puis confirme la livraison dans le fil.";
      this.publish(id, "admin", [{ text }], save);
      await this.projects.wake(id, "admin");
    } else this.ctx.storage.transactionSync(() => save(null));
    return json(this.projects.info(id, true));
  }

  async api(request, path, url) {
    const token = request.headers.get("Authorization")?.match(/^Bearer (ia_[a-f0-9]{64})$/i)?.[1];
    if (!token) fail(401, "Token Bearer requis");
    const hash = await digest(token);
    const authenticate = () => {
      const [agent] = this.sql.exec(
        "SELECT substr(id,-1) AS id,project,sealed IS NOT NULL AS saved FROM agents WHERE hash=?",
        hash,
      );
      if (!agent) fail(401, "Token invalide");
      return agent;
    };
    const { id: agent, project: id, saved } = authenticate();
    const questions = new Questions(this.ctx.storage, id);
    if (url.searchParams.has("project") && cursor(url.searchParams, "project") !== id)
      fail(403, "Ce token appartient à une autre conversation.");
    // Les anciens tokens sont présentés par l'agent lui-même, après vérification de leur empreinte.
    if (!saved && this.env.TOKEN_ENCRYPTION_KEY) {
      try {
        const sealed = await seal(this.env, id, agent, token);
        this.sql.exec("UPDATE agents SET sealed=? WHERE hash=? AND sealed IS NULL", sealed, hash);
      } catch {
        console.error(JSON.stringify({ event: "migration_token_indisponible" }));
      }
      authenticate();
    }
    const role = (expected) => {
      if (agent !== expected) fail(403, "Commande réservée à l’autre agent.");
    };
    const get = request.method === "GET";
    if (agent === "A") this.projects.countCall(id);
    const jobs = new Jobs(this.sql, id, agent);
    const producer = agent === "B" || agent === "C";
    const requireProducer = () => {
      if (!producer) fail(403, "Commande réservée à Muse et Twin.");
    };
    const info = () => {
      const p = this.projects.info(id);
      if (agent === "A") p.imageMaxBytes = (p.storage ? 90 : 1) * MiB;
      if (producer) {
        p.mediaMaxBytes = (p.storage ? 90 : 1) * MiB;
        delete p.folder;
        delete p.storage;
        delete p.routing;
      }
      return p;
    };
    const context = async () => ({
      project: info(),
      flowCredits: this.flowCredits(id),
      jobs: jobs.list(),
      work: this.projects.work(id),
      checkpoint: this.projects.checkpoint(id),
      notes: this.projects.notes(id),
      events: this.list(new URLSearchParams("limit=10"), id, agent),
      questions: await questions.list(new URLSearchParams(), agent).json(),
    });
    if (path === "/api/guide") {
      if (!get) fail(405, "Méthode refusée");
      if (url.searchParams.has("role")) role(url.searchParams.get("role"));
      const guide = agentGuide(agent, info(), url.searchParams.get("topic"));
      if (!guide) fail(404, "Rubrique introuvable pour cet agent. Consultez GET /api/guide?topic=start.");
      return json({ agent, project: id, guide });
    }
    if (path === "/api/start" && request.method === "POST") {
      if (url.searchParams.has("role")) role(url.searchParams.get("role"));
      if (producer) {
        const watch = await (await this.projects.watch(id, questions.state().available, agent)).json();
        authenticate();
        const project = info();
        const result = { agent, guide: agentGuide(agent, project, "start"), project, watch };
        if (agent === "B" && !watch.stop && watch.jobs.length === 0) result.flowCreditCheck = "start";
        return json(result);
      }
      await this.projects.brainStart(id);
      const state = await context();
      authenticate();
      let bucket = null;
      try {
        bucket = await this.projects.brainAccess(id, authenticate);
      } catch (error) {
        // Une panne de B2 n’empêche pas la reprise des notes et du fil.
        if (error instanceof Response && error.status === 401) throw error;
        bucket = {
          error: error instanceof Response ? (await error.json()).error : "Stockage indisponible.",
        };
      }
      authenticate();
      return json({ agent, guide: agentGuide(agent, state.project, "start"), ...state, bucket });
    }
    const authorizeWrite = () => {
      authenticate();
      if (producer && jobs.stopped()) fail(409, "Veille arrêtée par l’administrateur.");
    };
    if (!get) authorizeWrite();
    if (path === "/api/github" && get) {
      const p = info();
      const { repo, issue, ...progress } = moveStatus(this.sql, id) ?? {};
      return json({ ssh: !!p.ssh, request: p.githubRequest ?? null,
        progress: p.githubRequest && repo ? { ...progress, ...this.projects.moveActivity.get(id) } : null });
    }
    if (path === "/api/github/assemble" && request.method === "POST")
      return json(await assemble(this.projects,id,agent,await parse(request),authorizeWrite));
    if (path === "/api/github/ssh" && request.method === "POST") {
      const p = this.projects.get(id);
      const mixed = hybrid(this.sql,id);
      if ((!mixed && !p.bucket?.startsWith("github:")) || this.projects.movingProject(id))
        fail(409, "Attendez la fin du transfert vers GitHub.");
      const repo = mixed?.repo ?? p.bucket.slice(7);
      requireKey(this.sql, {...p,bucket:"github:"+repo});
      return json(await readKey(this.env, this.sql, id, repo, branchName(p.folder), authorizeWrite));
    }
    if (path === "/api/github/move" && request.method === "POST") {
      const { event } = await parse(request);
      const grant = currentGrant(this.sql, id);
      const check = () => {
        authorizeWrite();
        const now = currentGrant(this.sql, id);
        if (!grant?.executor || grant.executor !== agent || grant.requestId !== event ||
            now?.requestId !== event || now.revision !== grant.revision)
          fail(403, "Déplacement non autorisé pour cet agent ou cette demande.");
      };
      check();
      const state = moveStatus(this.sql, id, true), p = this.projects.get(id);
      if (state ? state.requestId !== event || state.repo !== grant.repo : p.bucket !== grant.source)
        fail(409, "Le transfert ou le stockage a changé.");
      if (state?.background && !state.paused) {
        const { issue, repo, ...progress } = moveStatus(this.sql, id);
        return json(progress, 202);
      }
      const result = await this.projects.move(id, {
        action: state ? "next" : "start", folder: p.folder, repo: grant.repo, background: true,
      }, check, grant);
      await this.projects.schedule();
      return result;
    }
    if (path === "/api/reactions" && request.method === "POST") {
      const data = await parse(request);
      authorizeWrite();
      return this.react(id, agent, data);
    }
    if (path === "/api/flow-credits") {
      if (get && (agent === "A" || agent === "B")) return json({ flowCredits: this.flowCredits(id) });
      role("B");
      if (request.method !== "POST") fail(405, "Méthode refusée");
      const data = await parse(request);
      authorizeWrite();
      return json({ flowCredits: this.reportFlow(id, jobs, data) }, 201);
    }
    if (path === "/api/work") {
      role("A");
      if (get)
        return json({
          work: this.projects.work(id),
          jobs: jobs.list(),
          flowCredits: this.flowCredits(id),
        });
      if (request.method !== "POST") fail(405, "Méthode refusée");
      const data = await parse(request, 8192);
      authorizeWrite();
      return this.projects.setWork(id, data);
    }
    const progress = path.match(/^\/api\/jobs\/(\d+)\/progress$/);
    if (progress && request.method === "POST") {
      requireProducer();
      const data = await parse(request);
      authorizeWrite();
      if (!Number.isSafeInteger(+progress[1])) fail(400, "Identifiant incorrect.");
      return json(jobs.progress(+progress[1], data));
    }
    const job = path.match(/^\/api\/jobs(?:\/(\d+))?$/);
    if (job) {
      const number = job[1] && Number(job[1]);
      if (job[1] && (!Number.isSafeInteger(number) || !number)) fail(400, "Identifiant incorrect.");
      if (get) return json(number ? jobs.get(number) : { items: jobs.list() });
      if (request.method !== "POST") fail(405, "Méthode refusée");
      const data = await parse(request, 32768);
      authorizeWrite();
      const p = this.projects.get(id);
      const publish = (text, save, attachments) => this.publish(id, agent, [{ text, attachments }], save)[0];
      if (!number) role("A");
      const result = number
        ? jobs.update(p, agent, number, data, publish)
        : jobs.create(p, data, publish);
      if (agent === "A") await this.projects.activity(id);
      else if (["done", "failed"].includes(result.state))
        await this.projects.wake(id, result.state, result.id);
      if (
        agent === "B" &&
        mediaFamily(result.kind) === "audio" &&
        ["done", "failed"].includes(result.state) &&
        !this.sql
          .exec("SELECT 1 FROM flow_credits WHERE project=? AND job=? LIMIT 1", id, result.id)
          .toArray().length
      )
        result.flowCreditCheck = "generation";
      return json(result, number ? 200 : 201);
    }
    if (path === "/api/context" && get) {
      role("A");
      return json(await context());
    }
    if (path === "/api/project" && get) {
      if (producer) this.projects.expire();
      const p = info();
      if (producer) p.brain = this.projects.brainContact(p);
      return json(p);
    }
    if (path === "/api/storage/sort" && request.method === "POST") {
      role("A");
      return this.projects.locations.sort(id, await parse(request), authorizeWrite);
    }
    if (path === "/api/storage/meta" && get) {
      role("A");
      return this.projects.locations.details(id,url,authenticate);
    }
    if (path === "/api/storage" || path === "/api/bucket") {
      role("A");
      if (!get && request.method !== "POST") fail(405, "Méthode refusée");
      if (get && !url.searchParams.has("path")) {
        if (path === "/api/storage") return this.projects.locations.list(id,url,authenticate);
        const p = this.projects.get(id);
        if (!this.projects.wide(id) || this.projects.sharedBucket(id,p.bucket)) {
          const prefix = p.folder+"/";
          const cursor = url.searchParams.get("cursor");
          if (cursor && !cursor.startsWith(prefix)) fail(403,"Curseur hors du projet.");
          if (cursor) url.searchParams.set("cursor",cursor.slice(prefix.length));
          if (hybrid(this.sql,id) && !url.searchParams.has("source")) url.searchParams.set("source","b2");
          const page = await (await this.projects.locations.list(id,url,authenticate)).json();
          for (const file of page.items) file.path = prefix+file.path;
          if (page.next) page.next = prefix+page.next;
          return json(page);
        }
      }
      const response = await this.projects.files(id, request, url, authenticate, path === "/api/bucket");
      if (!get) {
        authorizeWrite();
        await this.projects.activity(id);
      }
      return response;
    }
    if (path === "/api/watch" && get) {
      requireProducer();
      return this.projects.watch(id, questions.state().available, agent);
    }
    if (path === "/api/notes" && get) {
      role("A");
      return this.projects.note(id, url.searchParams.get("name"));
    }
    if (
      request.method === "POST" &&
      ["/api/notes", "/api/state", "/api/seen", "/api/remind"].includes(path)
    ) {
      const data = await parse(request, path === "/api/notes" ? 400000 : 4096);
      authorizeWrite();
      if (path === "/api/seen") return this.projects.acknowledge(id, data.event, agent);
      if (path === "/api/remind") {
        requireProducer();
        return this.projects.remind(id, data.incident, questions.state().available);
      }
      role("A");
      if (path === "/api/state") return this.projects.transition(id, data.state, false);
      if (!data.name || typeof data.text !== "string") fail(400, "Nom et contenu requis.");
      const response = this.projects.note(id, data.name, data.text);
      await this.projects.activity(id);
      return response;
    }
    if (request.method === "GET") {
      if (path === "/api/status") {
        const { mode, available } = questions.state();
        return json({ mode, available });
      }
      if (path === "/api/questions") return questions.list(url.searchParams, agent);
      const question = path.match(/^\/api\/questions\/(\d+)$/);
      if (question) return json(questions.get(+question[1], agent));
      if (path === "/api/me")
        return json({
          project: id,
          agent,
          peer: agent === "A" ? "B" : "A",
          peers: agents.filter((a) => a !== agent && (a !== "C" || jobs.twinEnabled())),
        });
      if (path === "/api/events") {
        const result = this.list(url.searchParams, id, agent);
        if (producer) for (const item of result.items) delete item.path;
        return json({ agent, ...result });
      }
      return this.download(request, path, id, authenticate);
    }
    if (request.method !== "POST") fail(405, "Méthode refusée");
    if (path === "/api/questions") {
      const body = await parse(request, 32768);
      questions.requireAvailable();
      await this.projects.checkLinks(id, agent, body.text, authorizeWrite);
      authorizeWrite();
      const result = questions.create(agent, body);
      if (agent === "A") await this.projects.activity(id);
      return result;
    }
    let text = null,
      replyTo,
      attachments,
      name = null,
      bytes = null;
    if (path === "/api/messages") {
      const body = await parse(request, 64 * 1024);
      replyTo = body.replyTo;
      if (body.attachments !== undefined) {
        if (!Array.isArray(body.attachments) || body.attachments.length > 5)
          fail(400, "Cinq documents maximum.");
        if (body.attachments.length) attachments = questions.references(body.attachments);
      }
      if (attachments && body.text === undefined) body.text = "";
      if (
        typeof body.text !== "string" ||
        (!body.text.trim() && !attachments) ||
        body.text.length > 8000
      ) {
        fail(400, "Message attendu, de 1 à 8 000 caractères");
      }
      text = body.text;
      if (body.final === true && !recipients(text).includes("admin")) {
        text = "@utilisateur " + text;
        if (text.length > 8000) fail(400, "Message final trop long avec la mention.");
      }
      await this.projects.checkLinks(id, agent, text, authorizeWrite);
    } else if (path === "/api/files") {
      replyTo = url.searchParams.get("replyTo");
      // Vérifier la cible avant tout dépôt distant.
      if (replyTo !== null) this.target(id, agent, replyTo);
      try {
        name = decodeURIComponent(request.headers.get("X-File-Name") || "").trim();
      } catch {
        fail(400, "Encodage de nom invalide");
      }
      validateName(name);
      const size = Number(request.headers.get("content-length"));
      if (size > MiB && (producer || previewType(name)?.startsWith("image/"))) {
        if (!this.projects.get(id).bucket) fail(413, "Sans stockage distant, envoyez un aperçu de 1 Mio maximum.");
        if (!request.body || !Number.isSafeInteger(size) || size > 90 * MiB)
          fail(413, "Média limité à 90 Mio.");
        const stream = await mediaStream(request, name);
        const folder = agent === "A" ? "pièces-jointes" : agent === "C" ? "twin" : "muse";
        const remotePath = folder + "/" + crypto.randomUUID() + "/" + name;
        const target = new URL(request.url);
        target.search = "";
        target.searchParams.set("path", remotePath);
        const upload = {
          method: "POST",
          body: stream,
          headers: new Headers({ "content-length": String(size) }),
        };
        authorizeWrite();
        const stored = await this.projects.files(id, upload, target, authenticate);
        const {source} = await stored.json();
        authorizeWrite();
        const [event] = this.publish(id, agent, [{ name, size, path: remotePath, replyTo, source }]);
        if (agent === "A") await this.projects.activity(id);
        else if (event.mentions.includes("A")) await this.projects.wake(id, "mention");
        delete event.path;
        return json(event, 201);
      }
      bytes = await readBytes(request, MiB);
      if (producer) validateMedia(name, bytes);
    } else fail(404, "Ressource introuvable");

    // Une révocation a pu intervenir pendant la lecture du corps.
    authorizeWrite();
    const [event] = this.publish(id, agent, [
      { text, name, size: bytes?.byteLength, bytes, replyTo, attachments },
    ]);
    if (agent === "A") await this.projects.activity(id);
    else if (event.mentions.includes("A")) await this.projects.wake(id, "mention");
    return json(event, 201);
  }

  // Les pièces gardent leurs propres identifiants pour la commande « recevoir ».
  // Une transaction commune empêche une publication partielle ou entrelacée.
  publish(project, agent, parts, save) {
    const time = Date.now();
    const encoder = new TextEncoder();
    if (parts.some(p => /-----BEGIN (?:OPENSSH |RSA |EC |ENCRYPTED )?PRIVATE KEY-----/.test(p.text)))
      fail(400, "Clé privée détectée. Utilisez le formulaire SSH dédié et retirez la clé du message.");
    const head = parts[0];
    let reply = null,
      author;
    if (head.replyTo != null) {
      const ref = this.target(project, agent, head.replyTo);
      author = ref.agent;
      if (ref.attachments) ref.attachments = JSON.parse(ref.attachments);
      reply = JSON.stringify({
        id: ref.id,
        agent: ref.agent,
        text: ref.credits ? "Relevé de crédits" : excerpt(ref),
      });
    }
    const attachments = head.attachments ? JSON.stringify(head.attachments) : null;
    const cost = parts.reduce(
      (sum, p) =>
        sum +
        512 +
        (p.bytes?.byteLength ?? 0) +
        encoder.encode((p.text ?? "") + (p.path ?? "") + (p.name ?? "")).length,
      encoder.encode((reply || "") + (attachments || "")).length,
    );
    return this.ctx.storage.transactionSync(() => {
      const { bytes: used } = this.sql.exec("SELECT bytes FROM usage WHERE id=1").one();
      if (used + cost > 256 * MiB) fail(507, "Quota du salon atteint");
      this.sql.exec("UPDATE usage SET bytes=bytes+? WHERE id=1", cost);
      const roles = head.targets ?? recipients(head.text || "");
      if (author && author !== agent && !roles.includes(author)) roles.push(author);
      const mentions = roles.length ? JSON.stringify(roles) : null;
      let first;
      const events = parts.map(
        ({ text = null, name = null, size = null, bytes, path = null, source }, index) => {
          const quote = index === 0 ? reply : null;
          const documents = index === 0 ? attachments : null;
          const { id } = this.sql
            .exec(
              "INSERT INTO events(project,agent,time,text,name,size,batch,path,mentions,reply,attachments,question) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id",
              project,
              agent,
              time,
              text,
              name,
              size,
              first ?? null,
              path,
              mentions,
              quote,
              documents,
              head.question ?? null,
            )
            .one();
          if (agent==="admin" && path) this.uploads.acknowledge(project,path,source);
          if (path && source != null) {
            const selected = this.projects.locations.source(this.projects.get(project),source,path);
            this.sql.exec("INSERT INTO file_sources VALUES(?,?)",id,selected);
          }
          if (bytes) this.sql.exec("INSERT INTO files VALUES (?,?)", id, bytes);
          if (!first && parts.length > 1) {
            first = id;
            this.sql.exec("UPDATE events SET batch=? WHERE id=?", id, id);
          }
          return addressedTo(
            {
              mentions,
              reply: quote,
              attachments: documents,
              question: head.question,
              id,
              agent,
              time,
              text,
              name,
              size,
              ...(first && { batch: first }),
              ...(path && { path }),
            },
            agent,
          );
        },
      );
      if (save) save(events[0].id);
      return events;
    });
  }

  async fetch(request) {
    if (this.temporary) return temporary(this.ctx, request);
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      return path.startsWith("/admin/")
        ? await this.admin(request, path, url)
        : await this.api(request, path, url);
    } catch (error) {
      if (error instanceof Response) return error;
      if (/SQLITE_TOOBIG|database string or blob too big/i.test(error.message))
        return json({ error: "Les données dépassent la capacité de stockage d’un enregistrement." }, 413);
      console.error(JSON.stringify({ event: "erreur_salon", type: error.name }));
      return json({ error: "Erreur interne du salon" }, 500);
    }
  }
}
