import { handles, recipients } from "./ui/mentions.js";

// Les anciennes demandes restent réservées à leur auteur et à l’administrateur.
const modes = ["online", "dnd", "offline"];
const validId = (n) => Number.isSafeInteger(n) && n > 0;
const json = (body, status = 200) => Response.json(body, { status });
function reject(message, status = 400) {
  throw json({ error: message }, status);
}
function clean(value, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    reject("Texte attendu, de 1 à " + max + " caractères.");
  return value.trim();
}
export function mediaType(data) {
  const b = new Uint8Array(data);
  const has = (pos, ...bytes) => bytes.every((v, i) => b[pos + i] === v);
  if (b.length >= 33 && has(0, 137, 80, 78, 71, 13, 10, 26, 10) && has(12, 73, 72, 68, 82))
    return "image/png";
  if (b.length >= 16 && has(0, 255, 216, 255)) return "image/jpeg";
  if (b.length >= 20 && has(0, 82, 73, 70, 70) && has(8, 87, 69, 66, 80, 86, 80, 56))
    return "image/webp";
  return null;
}
function decode(row) {
  return {
    ...row,
    shared: !!row.shared,
    mentions: row.shared ? recipients("@utilisateur " + row.text) : ["admin"],
    options: JSON.parse(row.options),
    answer: JSON.parse(row.answer),
  };
}

export class Questions {
  constructor(storage, project) {
    this.project = project;
    this.storage = storage;
    this.sql = storage.sql;
  }
  static migrate(sql) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS availability (
        id INTEGER PRIMARY KEY, mode TEXT NOT NULL, revision INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO availability VALUES(1, 'online', 0);
      CREATE TABLE IF NOT EXISTS questions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, time INTEGER NOT NULL,
        text TEXT NOT NULL, kind TEXT NOT NULL, options TEXT NOT NULL,
        answer TEXT, answered INTEGER
      );
      CREATE INDEX IF NOT EXISTS pending_questions ON questions(agent, id) WHERE answered IS NULL;
      CREATE INDEX IF NOT EXISTS latest_pending ON questions(id) WHERE answered IS NULL;
      CREATE INDEX IF NOT EXISTS agent_questions ON questions(agent,id);
    `);
  }
  state() {
    const { mode, revision } = this.sql.exec("SELECT mode,revision FROM availability WHERE id=1").one();
    return { mode, revision, available: mode === "online" };
  }
  summary() {
    const { pending } = this.sql
      .exec(
        "SELECT COUNT(*) AS pending FROM questions WHERE project=? AND answered IS NULL",
        this.project,
      )
      .one();
    const [next] = this.sql.exec(
      "SELECT id,agent,kind,text FROM questions WHERE project=? AND answered IS NULL ORDER BY id DESC LIMIT 1",
      this.project,
    );
    return { ...this.state(), pending, next: next ?? null };
  }
  update(mode) {
    if (!modes.includes(mode)) reject("Statut inconnu.");
    this.sql.exec("UPDATE availability SET mode=?,revision=revision+1 WHERE id=1", mode);
    return json(this.summary());
  }
  image(id, preview = false) {
    if (!validId(id)) reject("Identifiant de fichier invalide.");
    const [row] = this.sql.exec(
      "SELECT name,data FROM events JOIN files USING(id) WHERE id=? AND project=?",
      id,
      this.project,
    );
    if (!row) reject("Fichier introuvable.", 404);
    const type = mediaType(row.data);
    if (!type) reject("Format non pris en charge. Utilisez PNG, JPEG ou WebP.", 415);
    if (preview)
      return new Response(row.data, {
        headers: { "Content-Type": type, "Content-Disposition": "inline" },
      });
    return { fileId: id, label: row.name };
  }
  get(id, agent) {
    if (!validId(id)) reject("Identifiant de question invalide.");
    const [row] = this.sql.exec("SELECT * FROM questions WHERE id=? AND project=?", id, this.project);
    if (!row || (agent && !row.shared && row.agent !== agent)) reject("Question introuvable.", 404);
    return decode(row);
  }
  list(params, agent) {
    const before = params.has("before") ? Number(params.get("before")) : Number.MAX_SAFE_INTEGER;
    if (!validId(before)) reject("Curseur invalide.");
    const filter = params.get("state") || "all";
    if (!["pending", "answered", "all"].includes(filter)) reject("Filtre invalide.");
    let sql = "SELECT * FROM questions WHERE project=? AND id < ?";
    const args = [this.project, before];
    if (agent) {
      sql += " AND (shared=1 OR agent=?)";
      args.push(agent);
    }
    if (filter === "pending") sql += " AND answered IS NULL";
    if (filter === "answered") sql += " AND answered IS NOT NULL";
    const rows = this.sql.exec(sql + " ORDER BY id DESC LIMIT 21", ...args).toArray();
    return json({ items: rows.slice(0, 20).map(decode), more: rows.length > 20 });
  }
  // Même transaction que la question ou la réponse. Les options et les
  // noms de fichiers ne doivent pas déclencher de mentions supplémentaires.
  publish(q, author, role, content, suffix = "") {
    const reply = author === "admin";
    const tag = recipients(content).includes(role) ? "" : handles[role] + " ";
    const title = reply ? "Réponse" : "Question";
    const text = `[${title} #${q.id}] ${tag}${content}${suffix}`.trim();
    const targets = recipients(tag + content);
    this.sql.exec(
      "INSERT INTO events(project,agent,time,text,mentions,question) VALUES(?,?,?,?,?,?)",
      this.project,
      author,
      reply ? q.answered : q.time,
      text,
      JSON.stringify(targets),
      q.id,
    );
    return 512 + new TextEncoder().encode(text).length;
  }
  create(agent, body) {
    const { available, mode } = this.state();
    if (!available) throw json({ error: "Administrateur indisponible.", mode }, 409);
    const text = clean(body.text, 2000);
    if (body.images !== undefined && body.choices !== undefined)
      reject("Choisissez les images ou les options.");
    const kind = body.images !== undefined ? "images" : body.choices !== undefined ? "choice" : "text";
    const values = kind === "images" ? body.images : body.choices;
    let options = [];
    if (kind !== "text") {
      if (!Array.isArray(values) || values.length < 2 || values.length > 4)
        reject("Indiquez de 2 à 4 possibilités.");
      const unique = kind === "images" ? values : values.map((v) => clean(v, 140));
      if (new Set(unique).size !== unique.length) reject("Les possibilités doivent être distinctes.");
      options = unique.map((v) => (kind === "images" ? this.image(v) : { label: v }));
    }
    return this.storage.transactionSync(() => {
      const { count } = this.sql
        .exec(
          "SELECT COUNT(*) AS count FROM questions WHERE project=? AND agent=? AND answered IS NULL",
          this.project,
          agent,
        )
        .one();
      if (count >= 10) reject("Dix questions sont déjà en attente pour cet agent.", 429);
      // Réserver la place de la réponse même si les fichiers remplissent ensuite le salon.
      // Réserver aussi le futur événement de réponse dans le fil.
      const cost = 2 * 16640 + new TextEncoder().encode(text + JSON.stringify(options)).length;
      const row = this.sql
        .exec(
          "INSERT INTO questions(project,agent,time,text,kind,options,shared) VALUES (?,?,?,?,?,?,1) RETURNING *",
          this.project,
          agent,
          Date.now(),
          text,
          kind,
          JSON.stringify(options),
        )
        .one();
      const choices = options
        .map((o, i) => "\n" + (i + 1) + ". " + o.label + (o.fileId ? " (#" + o.fileId + ")" : ""))
        .join("");
      const total = cost + this.publish(row, agent, "admin", text, choices);
      const { bytes } = this.sql.exec("SELECT bytes FROM usage WHERE id=1").one();
      if (bytes + total > 256 * 1024 * 1024) reject("Quota du salon atteint.", 507);
      this.sql.exec("UPDATE usage SET bytes=bytes+? WHERE id=1", total);
      this.sql.exec("UPDATE availability SET revision=revision+1 WHERE id=1");
      return json(decode(row), 201);
    });
  }
  answer(id, body) {
    return this.storage.transactionSync(() => {
      const q = this.get(id);
      if (q.answered !== null) reject("Cette question a déjà reçu une réponse.", 409);
      const text = body.text === undefined || body.text === "" ? "" : clean(body.text, 4000);
      let answer = { text };
      if (q.kind === "text") {
        if (!text || body.selected !== undefined) reject("Saisissez une réponse.");
      } else {
        const selected = body.selected;
        if (!validId(selected) || selected > q.options.length) reject("Sélectionnez une proposition.");
        answer = { text, selected, ...q.options[selected - 1] };
      }
      const row = this.sql
        .exec(
          "UPDATE questions SET answer=?, answered=? WHERE id=? RETURNING *",
          JSON.stringify(answer),
          Date.now(),
          id,
        )
        .one();
      this.sql.exec("UPDATE availability SET revision=revision+1 WHERE id=1");
      if (row.shared) {
        const choice = answer.selected
          ? "Choix " +
            answer.selected +
            " · " +
            answer.label +
            (answer.fileId ? " (#" + answer.fileId + ")" : "")
          : "";
        this.publish(row, "admin", q.agent, text, choice ? (text ? "\n" : "") + choice : "");
      }
      return decode(row);
    });
  }
}
