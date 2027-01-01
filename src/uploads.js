import { relativePath } from "./storage.js";
import { connectGit, gitPath } from "./github.js";
import { hybrid } from "./locations.js";
import { stop } from "./github-access.js";

const block = 512 * 1024;
const chunk = 8 * block;
const group = 64 * chunk;
const volume = 16 * chunk; // Un PUT Git LFS de 64 Mio maximum.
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
  const params = new URL(request.url).searchParams;
  let n = Number(params.get("from")) / block;
  const limit = Math.ceil(Number(params.get("to")) / block);
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (n >= limit) return controller.close();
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
    projects.sql.exec(`CREATE TABLE IF NOT EXISTS upload_lfs(
      ticket TEXT PRIMARY KEY, parts TEXT, ceiling INTEGER)`);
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
    sql.exec("DELETE FROM upload_lfs WHERE ticket NOT IN (SELECT ticket FROM uploads)");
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
      sql.exec("DELETE FROM upload_lfs WHERE ticket=?", ticket);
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
      function stream(start = 0, length = size) {
        const last = Math.ceil((start + length) / group);
        let index = Math.floor(start / group),
          reader,
          remaining = length;
        return new ReadableStream({
          async pull(controller) {
            for (;;) {
              if (!reader) {
                if (index === last) {
                  if (remaining !== 0) throw Error("Fichier temporaire incomplet");
                  return controller.close();
                }
                fresh();
                const from = Math.max(0, start - index * group);
                const to = Math.min(group, start + length - index * group);
                const res = await shard(index++).fetch("https://temp/?from=" + from + "&to=" + to);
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
      // Ne publier la branche qu’après relecture et vérification de chaque
      // volume. Les octets et les empreintes proviennent uniquement du Worker.
      let verifiedParts;
      if (source === "github") {
        const [saved] = sql.exec("SELECT parts,ceiling FROM upload_lfs WHERE ticket=?", ticket);
        verifiedParts = saved ? JSON.parse(saved.parts) : [];
        let ceiling = saved?.ceiling ?? volume;
        let done = verifiedParts.reduce((total, part) => total + part.size, 0);
        const config = await locations.config(projects.get(id), source);
        const git = await connectGit(projects.env, config, fresh);
        while (done < size) {
          const length = Math.min(size - done, ceiling);
          const read = () => stream(done, length);
          try {
            const part = await git.uploadPart(read(), length, () => new Response(read()));
            verifiedParts.push(part);
            done += length;
          } catch (error) {
            if (!(error instanceof Response) || error.status !== 413 || length <= chunk) throw error;
            // Une passerelle peut imposer une limite encore plus basse.
            ceiling = Math.max(chunk, Math.floor(length / (2 * chunk)) * chunk);
          }
          fresh();
          sql.exec(
            "INSERT OR REPLACE INTO upload_lfs VALUES(?,?,?)",
            ticket,
            JSON.stringify(verifiedParts),
            ceiling,
          );
          if (done < size && url.searchParams.has("step"))
            return Response.json({ pending: true, verifiedBytes: done }, { status: 202 });
        }
      }
      const dest = new URL(url);
      dest.search = new URLSearchParams({ path, source });
      const upload = {
        method: "POST",
        headers: new Headers({ "Content-Length": String(size) }),
        verifiedParts,
        body: verifiedParts ? null : stream(),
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
