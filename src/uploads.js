import { relativePath } from "./storage.js";
import { gitPath } from "./github.js";
import { hybrid } from "./locations.js";
import { stop } from "./github-access.js";

const block = 512 * 1024;
const chunk = 8 * block;
const group = 64 * chunk;
const lifetime = 2 * 60 * 60 * 1000;
const maxBytes = 2_000_000_000;

// Instances temporaires distinctes du salon, de 256 Mio au plus. Aucune
// requête externe ne choisit une instance (index.js cible toujours principal).
export async function temporary(ctx, request) {
  const { storage } = ctx;
  const { sql } = storage;
  if (request.method === "DELETE") {
    await storage.deleteAll();
    return new Response(null);
  }
  sql.exec("CREATE TABLE IF NOT EXISTS upload_blocks(n INTEGER PRIMARY KEY, data BLOB)");
  if (request.method === "POST") {
    const start = Number(new URL(request.url).searchParams.get("start"));
    const bytes = await request.arrayBuffer();
    await storage.setAlarm(Date.now() + lifetime * 2);
    storage.transactionSync(() => {
      for (let i = 0; i < bytes.byteLength; i += block)
        sql.exec(
          "INSERT OR REPLACE INTO upload_blocks VALUES(?,?)",
          (start + i) / block,
          bytes.slice(i, i + block),
        );
    });
    return new Response(null);
  }
  let n = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        const [row] = sql.exec("SELECT data FROM upload_blocks WHERE n=?", n++);
        if (!row) return controller.close();
        controller.enqueue(new Uint8Array(row.data));
      },
    }),
  );
}

function target(p, source, sql) {
  const repo = source === "github" ? (hybrid(sql, p.id)?.repo ?? p.bucket) : p.bucket;
  return JSON.stringify([p.folder, repo]);
}

export class Uploads {
  constructor(ctx, projects) {
    this.ctx = ctx;
    this.projects = projects;
    this.busy = new Set();
    projects.sql.exec(`CREATE TABLE IF NOT EXISTS uploads(
      ticket TEXT PRIMARY KEY, project INTEGER, session BLOB, path TEXT, source TEXT,
      target TEXT, size INTEGER, offset INTEGER, expires INTEGER)`);
  }
  start(id, session, { path, size, source }) {
    const { sql, locations } = this.projects;
    const p = this.projects.get(id);
    relativePath(path);
    if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes)
      stop("Taille invalide. Maximum 2 Go.", 413);
    const selected = locations.source(p, source, path, true);
    if (selected === "github") gitPath(path);
    const ticket = crypto.randomUUID();
    sql.exec("DELETE FROM uploads WHERE expires<=?", Date.now());
    sql.exec(
      "INSERT INTO uploads VALUES(?,?,?,?,?,?,?,0,?)",
      ticket,
      id,
      session,
      path,
      selected,
      target(p, selected, sql),
      size,
      Date.now() + lifetime,
    );
    return Response.json({ ticket, chunk, source: selected });
  }
  async handle(id, session, url, check, read) {
    const { projects, ctx } = this;
    const { sql, locations } = projects;
    const ticket = url.searchParams.get("ticket");
    const [row] = sql.exec(
      "SELECT * FROM uploads WHERE ticket=? AND project=? AND session=? AND expires>?",
      ticket,
      id,
      session,
      Date.now(),
    );
    if (!row) stop("Transfert expiré ou introuvable. Relancez l’envoi.", 404);
    if (this.busy.has(ticket)) stop("Ce transfert est déjà en cours.");
    const { source, path, size, offset } = row;
    const fresh = () => {
      check();
      const p = projects.get(id);
      locations.source(p, source);
      if (
        target(p, source, sql) !== row.target ||
        projects.movingProject(id) ||
        locations.sorting.has(id)
      )
        stop("Le stockage du projet a changé. Relancez l’envoi.");
    };
    const shard = (i) => ctx.exports.Salon.getByName("upload:" + ticket + ":" + i);
    const count = Math.ceil(size / group);
    const clear = async () => {
      sql.exec("DELETE FROM uploads WHERE ticket=?", ticket);
      // L’alarme prend le relais si le navigateur se déconnecte.
      await Promise.allSettled(
        Array.from({ length: count }, (_, i) => shard(i).fetch("https://temp/", { method: "DELETE" })),
      );
    };
    this.busy.add(ticket);
    try {
      if (url.searchParams.has("cancel")) {
        await clear();
        return Response.json({ ok: true });
      }
      fresh();
      if (!url.searchParams.has("finish")) {
        if (url.searchParams.get("offset") !== String(offset) || offset >= size) stop("Bloc inattendu.");
        const length = Math.min(chunk, size - offset);
        const bytes = await read(length);
        if (bytes.byteLength !== length) stop("Bloc incomplet.", 400);
        fresh();
        const response = await shard(Math.floor(offset / group)).fetch(
          "https://temp/?start=" + (offset % group),
          { method: "POST", body: bytes },
        );
        if (!response.ok) stop("Écriture temporaire impossible.", 503);
        sql.exec(
          "UPDATE uploads SET offset=?,expires=? WHERE ticket=?",
          offset + length,
          Date.now() + lifetime,
          ticket,
        );
        return Response.json({ offset: offset + length });
      }
      if (offset !== size) stop("Le fichier est incomplet.");
      // Relecture bornée en mémoire, une fois pour B2, deux fois pour Git LFS
      // qui exige l’empreinte SHA-256 avant de fournir l’URL d’envoi.
      function stream() {
        let index = 0,
          reader,
          remaining = size;
        return new ReadableStream({
          async pull(controller) {
            for (;;) {
              if (!reader) {
                if (index === count) {
                  if (remaining !== 0) throw Error("Fichier temporaire incomplet");
                  return controller.close();
                }
                fresh();
                const res = await shard(index++).fetch("https://temp/");
                if (!res.ok) throw Error("Lecture temporaire impossible");
                reader = res.body.getReader();
              }
              const { done, value } = await reader.read();
              if (done) {
                reader = null;
                continue;
              }
              remaining -= value.byteLength;
              if (remaining < 0) throw Error("Taille incohérente");
              controller.enqueue(value);
              return;
            }
          },
          cancel() {
            return reader?.cancel();
          },
        });
      }
      const dest = new URL(url);
      dest.search = new URLSearchParams({ path, source });
      const upload = {
        method: "POST",
        headers: new Headers({ "Content-Length": String(size) }),
        body: stream(),
        replay: () => new Response(stream()),
      };
      const response = await projects.files(id, upload, dest, fresh);
      if (response.ok) await clear();
      return response;
    } finally {
      this.busy.delete(ticket);
    }
  }
}
