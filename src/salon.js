import { DurableObject } from "cloudflare:workers";

import { Projects, migrate } from "./projects.js";
import { Questions } from "./questions.js";
import { seal, unseal } from "./tokens.js";

const MiB = 1024 * 1024;
const TTL = 12 * 3600;
const cookie = "__Host-salon";
const agents = ["A", "B"];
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

export class Salon extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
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
      CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY, data BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY, bytes INTEGER NOT NULL);
      INSERT OR IGNORE INTO usage VALUES (1, 0);
    `);
    Questions.migrate(this.sql);
    migrate(ctx.storage);
    this.projects = new Projects(ctx, env);
  }
  async alarm() {
    this.projects.expire();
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
    if (path === "/admin/projects" && method === "POST") {
      const data = await parse(request, 65536);
      requireSession();
      return this.projects.save(data, null, requireSession);
    }
    if (path === "/admin/project" && method === "POST") {
      const data = await parse(request, 65536);
      requireSession();
      return this.projects.save(data, id, requireSession);
    }
    if (path === "/admin/state" && method === "POST") {
      const data = await parse(request);
      requireSession();
      return this.projects.transition(id, data.state, true);
    }
    if (path === "/admin/notes" && method === "GET")
      return this.projects.note(id, url.searchParams.get("name"));
    if (path === "/admin/storage/test" && method === "POST") {
      const data = await parse(request);
      requireSession();
      await this.projects.prepareStorage(data, data.existing === true ? id : null, requireSession, true);
      requireSession();
      return json({ ok: true });
    }
    if (path === "/admin/storage" && method === "GET")
      return this.projects.files(id, request, url, requireSession);
    if (path === "/admin/status" && method === "POST") {
      const body = await parse(request);
      requireSession();
      return questions.update(body.mode);
    }
    if (path === "/admin/questions" && method === "GET") return questions.list(url.searchParams);
    const reply = path.match(/^\/admin\/questions\/(\d+)\/answer$/);
    if (reply && method === "POST") {
      const data = await parse(request, 32768);
      requireSession();
      return questions.answer(+reply[1], data);
    }
    const preview = path.match(/^\/admin\/images\/(\d+)$/);
    if (preview && method === "GET") return questions.image(+preview[1], true);
    if (path === "/admin/logout" && method === "POST") {
      this.sql.exec("DELETE FROM sessions WHERE hash=?", hash);
      return json({ ok: true }, 200, sessionHeader("", 0));
    }
    const tokenRoute = path.match(/^\/admin\/tokens\/([AB])$/);
    const keyId = tokenRoute && (id === 1 ? "" : id + ":") + tokenRoute[1];
    if (tokenRoute && method === "GET") {
      if (request.headers.get("X-Salon") !== "dashboard") fail(403, "Accès réservé au tableau de bord.");
      const [row] = this.sql.exec("SELECT hash,sealed FROM agents WHERE id=? AND project=?", keyId, id);
      if (!row) fail(404, "Token révoqué ou absent.");
      if (!row.sealed) fail(409, "En attente de la prochaine connexion de l’agent.");
      const token = await unseal(this.env, id, tokenRoute[1], row.sealed);
      const fingerprint = await digest(token);
      requireSession();
      if (!crypto.subtle.timingSafeEqual(row.hash, fingerprint) ||
          !this.sql.exec("SELECT 1 FROM agents WHERE id=? AND hash=?", keyId, fingerprint).toArray().length)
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
      this.sql.exec("DELETE FROM agents WHERE id=?", keyId);
      return json({ ok: true });
    }
    if (path === "/admin/events" && method === "GET") {
      this.projects.expire();
      const active = this.sql
        .exec("SELECT substr(id,-1) AS id, created, sealed IS NOT NULL AS saved FROM agents WHERE project=?", id)
        .toArray();
      return json({
        ...this.list(url.searchParams, id),
        project: this.projects.info(id, true),
        projects: this.projects.list(),
        inbox: questions.summary(),
        agents: agents.map((id) => ({
          id,
          created: active.find((a) => a.id === id)?.created ?? null,
          saved: !!active.find((a) => a.id === id)?.saved,
        })),
      });
    }
    return this.download(request, path, id);
  }

  list(params, project) {
    const after = cursor(params, "after");
    const before = cursor(params, "before");
    if (after !== null && before !== null) fail(400, "Un seul curseur à la fois");
    const limit = cursor(params, "limit") ?? 50;
    if (!limit || limit > 100) fail(400, "Limite entre 1 et 100");
    const forward = after !== null;
    const where = forward ? "id > ?" : "id < ?";
    const order = forward ? "ASC" : "DESC";
    const items = this.sql
      .exec(
        `SELECT id,agent,time,text,name,size FROM events WHERE project=? AND ${where} ORDER BY id ${order} LIMIT ?`,
        project,
        after ?? before ?? Number.MAX_SAFE_INTEGER,
        limit + 1,
      )
      .toArray();
    const more = items.length > limit;
    if (more) items.pop();
    if (!forward) items.reverse();
    return { items, more };
  }

  download(request, path, project) {
    const match = path.match(/^\/(?:api|admin)\/files\/(\d+)$/);
    if (match && request.method === "GET" && Number.isSafeInteger(+match[1])) {
      const [row] = this.sql.exec(
        "SELECT name,data FROM events JOIN files USING(id) WHERE id=? AND project=?",
        +match[1],
        project,
      );
      if (!row) fail(404, "Fichier introuvable");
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

  async api(request, path, url) {
    const token = request.headers.get("Authorization")?.match(/^Bearer (ia_[a-f0-9]{64})$/i)?.[1];
    if (!token) fail(401, "Token Bearer requis");
    const hash = await digest(token);
    const authenticate = () => {
      const [agent] = this.sql.exec(
        "SELECT substr(id,-1) AS id,project,sealed IS NOT NULL AS saved FROM agents WHERE hash=?", hash,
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
    if (path === "/api/context" && get) {
      role("A");
      return json({
        project: this.projects.info(id),
        checkpoint: this.projects.checkpoint(id),
        notes: this.projects.notes(id),
        events: this.list(new URLSearchParams("limit=10"), id),
        questions: await questions.list(new URLSearchParams(), agent).json(),
      });
    }
    if (path === "/api/project" && get) return json(this.projects.info(id));
    if (path === "/api/storage" && (get || request.method === "POST")) {
      const response = await this.projects.files(id, request, url, authenticate);
      if (!get && agent === "A") {
        authenticate();
        await this.projects.activity(id);
      }
      return response;
    }
    if (path === "/api/watch" && get) {
      role("B");
      return this.projects.watch(id, questions.state().available);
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
      authenticate();
      if (path === "/api/seen") {
        role("B");
        return this.projects.acknowledge(id, data.event);
      }
      if (path === "/api/remind") {
        role("B");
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
      if (path === "/api/me") return json({ project: id, agent, peer: agent === "A" ? "B" : "A" });
      if (path === "/api/events") return json({ agent, ...this.list(url.searchParams, id) });
      return this.download(request, path, id);
    }
    if (request.method !== "POST") fail(405, "Méthode refusée");
    if (path === "/api/questions") {
      const body = await parse(request, 32768);
      authenticate();
      const result = questions.create(agent, body);
      if (agent === "A") await this.projects.activity(id);
      return result;
    }
    let text = null,
      name = null,
      bytes = null;
    if (path === "/api/messages") {
      const body = await parse(request, 64 * 1024);
      if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 8000) {
        fail(400, "Message attendu, de 1 à 8 000 caractères");
      }
      text = body.text;
    } else if (path === "/api/files") {
      try {
        name = decodeURIComponent(request.headers.get("X-File-Name") || "").trim();
      } catch {
        fail(400, "Encodage de nom invalide");
      }
      if (
        !name ||
        name.length > 150 ||
        /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
        /^\.{1,2}$/.test(name)
      ) {
        fail(400, "X-File-Name invalide");
      }
      bytes = await readBytes(request, MiB);
    } else fail(404, "Ressource introuvable");

    // Une révocation a pu intervenir pendant la lecture du corps.
    authenticate();
    const size = bytes?.byteLength ?? null;
    const cost = size ?? new TextEncoder().encode(text).length;
    const time = Date.now();
    const event = this.ctx.storage.transactionSync(() => {
      const { bytes: used } = this.sql.exec("SELECT bytes FROM usage WHERE id=1").one();
      if (used + cost + 512 > 256 * MiB) fail(507, "Quota du salon atteint");
      const { id: eventId } = this.sql
        .exec(
          "INSERT INTO events(project,agent,time,text,name,size) VALUES(?,?,?,?,?,?) RETURNING id",
          id,
          agent,
          time,
          text,
          name,
          size,
        )
        .one();
      if (bytes) this.sql.exec("INSERT INTO files VALUES (?,?)", eventId, bytes);
      this.sql.exec("UPDATE usage SET bytes=bytes+? WHERE id=1", cost + 512);
      return { id: eventId, agent, time, text, name, size };
    });
    if (agent === "A") await this.projects.activity(id);
    return json(event, 201);
  }

  async fetch(request) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      return path.startsWith("/admin/")
        ? await this.admin(request, path, url)
        : await this.api(request, path, url);
    } catch (error) {
      if (error instanceof Response) return error;
      console.error(JSON.stringify({ event: "erreur_salon", type: error.name }));
      return json({ error: "Erreur interne du salon" }, 500);
    }
  }
}
