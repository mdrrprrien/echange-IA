import { forReader, handles, recipients } from "./ui/mentions.js";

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
function decode(row, agent) {
  const answer = JSON.parse(row.answer);
  if (answer) answer.text = forReader(answer.text, agent);
  return {
    ...row,
    text: forReader(row.text, agent),
    shared: !!row.shared,
    mentions: row.shared ? recipients("@utilisateur " + row.text) : ["admin"],
    options: JSON.parse(row.options),
    attachments: JSON.parse(row.attachments),
    answer,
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
    if (
      !sql
        .exec("PRAGMA table_info(questions)")
        .toArray()
        .some((c) => c.name === "attachments")
    )
      sql.exec("ALTER TABLE questions ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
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
  // Références immuables du fil uniquement. Aucun chemin ou nom fourni par
  // l’agent ne doit remplacer celui que le Worker utilise pour lire le média.
  references(values, images = false) {
    const ids = new Set();
    return values.map((value) => {
      const fileId = typeof value === "number" ? value : value?.fileId;
      if (!validId(fileId)) reject("Identifiant de fichier invalide.");
      if (ids.has(fileId)) reject("Les fichiers doivent être distincts.");
      ids.add(fileId);
      const label = value.label === undefined ? null : clean(value.label, 140);
      if (images) {
        const image = this.image(fileId);
        return { fileId, label: label ?? image.label };
      }
      const [file] = this.sql.exec(
        "SELECT name,size FROM events WHERE project=? AND id=? AND name IS NOT NULL",
        this.project,
        fileId,
      );
      if (!file) reject("Fichier introuvable.", 404);
      return { fileId, label: label ?? file.name, ...file };
    });
  }
  // Une seule lecture pour les cartes de toute la page du tableau de bord.
  addPreviews(items) {
    const questions = items.filter((item) => item.question && item.agent !== "admin");
    if (!questions.length) return;
    const rows = this.sql.exec(
      "SELECT id,text,kind,options,attachments FROM questions WHERE project=? AND shared=1 AND id IN (SELECT value FROM json_each(?))",
      this.project,
      JSON.stringify(questions.map((item) => item.question)),
    );
    const cards = new Map();
    for (const row of rows) {
      const files = JSON.parse(row.attachments);
      if (row.kind === "files") files.push(...JSON.parse(row.options));
      if (row.kind === "images")
        files.push(...JSON.parse(row.options).map((o) => ({ ...o, image: true })));
      if (files.length) {
        const choices =
          row.kind === "choice"
            ? JSON.parse(row.options)
                .map((o, i) => "\n" + (i + 1) + ". " + o.label)
                .join("")
            : "";
        const tag = recipients(row.text).includes("admin") ? "" : handles.admin + " ";
        cards.set(row.id, {
          questionFiles: files,
          questionText: `[Question #${row.id}] ${tag}${row.text}${choices}`,
        });
      }
    }
    for (const item of questions) Object.assign(item, cards.get(item.question));
  }
  get(id, agent) {
    if (!validId(id)) reject("Identifiant de question invalide.");
    const [row] = this.sql.exec("SELECT * FROM questions WHERE id=? AND project=?", id, this.project);
    if (!row || (agent && !row.shared && row.agent !== agent)) reject("Question introuvable.", 404);
    return decode(row, agent);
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
    return json({ items: rows.slice(0, 20).map((row) => decode(row, agent)), more: rows.length > 20 });
  }
  // Même transaction que la question ou la réponse. Les options et les
  // noms de fichiers ne doivent pas déclencher de mentions supplémentaires.
  publish(q, content, suffix) {
    const tag = recipients(content).includes("admin") ? "" : handles.admin + " ";
    const text = `[Question #${q.id}] ${tag}${content}${suffix}`.trim();
    const targets = recipients(tag + content);
    this.sql.exec(
      "INSERT INTO events(project,agent,time,text,mentions,question) VALUES(?,?,?,?,?,?)",
      this.project,
      q.agent,
      q.time,
      text,
      JSON.stringify(targets),
      q.id,
    );
    return 512 + new TextEncoder().encode(text).length;
  }
  requireAvailable() {
    const { available, mode } = this.state();
    if (!available) throw json({ error: "Administrateur indisponible.", mode }, 409);
  }
  create(agent, body) {
    this.requireAvailable();
    const text = clean(body.text, 2000);
    const types = ["images", "choices", "files"].filter((key) => body[key] !== undefined);
    if (types.length > 1) reject("Choisissez un seul type de comparaison.");
    const kind = types[0] === "choices" ? "choice" : (types[0] ?? "text");
    const values = body[types[0]];
    const refs = body.attachments === undefined ? [] : body.attachments;
    if (!Array.isArray(refs) || refs.length > 5) reject("Cinq pièces jointes maximum.");
    const attachments = this.references(refs);
    let options = [];
    if (kind !== "text") {
      if (!Array.isArray(values) || values.length < 2 || values.length > 4)
        reject("Indiquez de 2 à 4 possibilités.");
      if (kind === "choice") {
        const labels = values.map((v) => clean(v, 140));
        if (new Set(labels).size !== labels.length) reject("Les possibilités doivent être distinctes.");
        options = labels.map((label) => ({ label }));
      } else options = this.references(values, kind === "images");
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
      const cost =
        2 * 16640 +
        new TextEncoder().encode(text + JSON.stringify(options) + JSON.stringify(attachments)).length;
      const row = this.sql
        .exec(
          "INSERT INTO questions(project,agent,time,text,kind,options,attachments,shared) VALUES (?,?,?,?,?,?,?,1) RETURNING *",
          this.project,
          agent,
          Date.now(),
          text,
          kind,
          JSON.stringify(options),
          JSON.stringify(attachments),
        )
        .one();
      const choices = options
        .map((o, i) => "\n" + (i + 1) + ". " + o.label + (o.fileId ? " (#" + o.fileId + ")" : ""))
        .join("");
      const files = attachments
        .map((o) => "\nPièce jointe · " + o.label + " (#" + o.fileId + ")")
        .join("");
      const total = cost + this.publish(row, text, choices + files);
      const { bytes } = this.sql.exec("SELECT bytes FROM usage WHERE id=1").one();
      if (bytes + total > 256 * 1024 * 1024) reject("Quota du salon atteint.", 507);
      this.sql.exec("UPDATE usage SET bytes=bytes+? WHERE id=1", total);
      this.sql.exec("UPDATE availability SET revision=revision+1 WHERE id=1");
      return json(decode(row), 201);
    });
  }
  answer(id, body, hasFiles, send) {
    return this.storage.transactionSync(() => {
      const q = this.get(id);
      if (hasFiles && !q.shared)
        reject("Impossible de publier un fichier dans une ancienne question privée.");
      if (q.answered !== null) reject("Cette question a déjà reçu une réponse.", 409);
      const text = body.text === undefined || body.text === "" ? "" : clean(body.text, 4000);
      let answer = { text };
      if (q.kind === "text") {
        if ((!text && !hasFiles) || body.selected !== undefined) reject("Saisissez une réponse.");
      } else {
        const selected = body.selected;
        if (!validId(selected) || selected > q.options.length) reject("Sélectionnez une proposition.");
        const { label, fileId } = q.options[selected - 1];
        answer = { text, selected, label, ...(fileId && { fileId }) };
      }
      if (q.shared) {
        const choice = answer.selected
          ? "Choix " +
            answer.selected +
            " · " +
            answer.label +
            (answer.fileId ? " (#" + answer.fileId + ")" : "")
          : "";
        const tag = recipients(text).includes(q.agent) ? "" : handles[q.agent] + " ";
        const [original] = this.sql.exec(
          "SELECT id FROM events WHERE project=? AND question=? AND agent=? ORDER BY id LIMIT 1",
          this.project,
          id,
          q.agent,
        );
        const events = send({
          text: (`[Réponse #${id}] ${tag}${text}` + (choice ? (text ? "\n" : "") + choice : "")).trim(),
          targets: recipients(tag + text),
          question: id,
          replyTo: original?.id,
        });
        if (hasFiles)
          answer.attachments = events.map(({ id, name, size }) => ({
            fileId: id,
            name,
            label: name,
            size,
          }));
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
      return decode(row);
    });
  }
}
