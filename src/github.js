import { largeFiles, threshold, pointer, physical, attributes, restoreAttributes, comparePaths } from "./lfs.js";
import { previewRemote } from "./media.js";
import { githubAccess, stop } from "./github-access.js";

export const github = (bucket) => bucket?.startsWith("github:");
export const branchName = (folder) => "projet-" + folder;
export function gitPath(path) {
  if (
    /^\.github\/workflows(?:\/|$)/i.test(path) ||
    path.split("/").some((part) => /^\.(?:git|gitattributes|lfsconfig)$/i.test(part))
  )
    stop("Chemin réservé à Git, Git LFS ou GitHub Actions. Aucun transfert de ces fichiers.", 400);
  return path;
}
const encode = new TextEncoder();
const hex = (data) => Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, "0")).join("");
const sha = (id) => {
  if (!/^[0-9a-f]{40}$/.test(id ?? "")) stop("Identifiant GitHub manquant ou invalide.", 502);
  return id;
};
const startBlob = async (size) => {
  const digest = new crypto.DigestStream("SHA-1");
  const writer = digest.getWriter();
  await writer.write(encode.encode("blob " + size + "\0"));
  return { writer, digest };
};
// Le JSON Base64 est produit par fragments, sans retenir une vidéo entière dans le Worker.
const first = '{"encoding":"base64","content":"',
  last = '"}';
async function blobBody(body, size, stream, expected) {
  const out = stream.getWriter();
  const { writer, digest } = await startBlob(size);
  const raw = expected && new crypto.DigestStream("SHA-1");
  const rawWriter = raw && raw.getWriter();
  try {
    await out.write(encode.encode(first));
    let rest = new Uint8Array(),
      count = 0;
    for await (const chunk of body) {
      count += chunk.length;
      if (count > size) stop("Taille de fichier incohérente.");
      await writer.write(chunk);
      if (rawWriter) await rawWriter.write(chunk);
      const bytes = new Uint8Array(rest.length + chunk.length);
      bytes.set(rest);
      bytes.set(chunk, rest.length);
      const n = bytes.length - (bytes.length % 3);
      for (let pos = 0; pos < n; pos += 24576) {
        const part = bytes.subarray(pos, Math.min(n, pos + 24576));
        await out.write(
          encode.encode(part.toBase64 ? part.toBase64() : btoa(String.fromCharCode(...part))),
        );
      }
      rest = bytes.slice(n);
    }
    if (count !== size) stop("Le fichier reçu est incomplet.");
    await writer.close();
    if (rawWriter) {
      await rawWriter.close();
      if (hex(await raw.digest) !== expected) stop("Empreinte du fichier source incorrecte.");
    }
    if (rest.length) await out.write(encode.encode(btoa(String.fromCharCode(...rest))));
    await out.write(encode.encode(last));
    await out.close();
    return hex(await digest.digest);
  } catch (e) {
    await out.abort(e).catch(() => {});
    throw e;
  }
}

// Les lectures ciblent toujours un objet immuable. Si GitHub ignore Range,
// extraire la plage localement en flux pour le lecteur multimédia.
function sliceBody(response, size, range) {
  if (!range || response.status === 206) return response;
  const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range);
  const start = +a,
    end = Math.min(+b, size - 1);
  let offset = 0;
  const stream = new TransformStream({
    transform(chunk, c) {
      const from = Math.max(0, start - offset),
        to = Math.min(chunk.length, end + 1 - offset);
      if (to > from) c.enqueue(chunk.subarray(from, to));
      offset += chunk.length;
      if (offset > end) c.terminate();
    },
  });
  return new Response(response.body.pipeThrough(stream), {
    status: 206,
    headers: { "Content-Range": `bytes ${start}-${end}/${size}` },
  });
}

export async function connectGit(env, project, check) {
  if (!github(project.bucket)) stop("Ce projet n’utilise pas GitHub.");
  const repo = project.bucket.slice(7);
  const { api, meta, token } = await githubAccess(env, project.sql, repo, check);
  const branch = branchName(project.folder);
  if (meta.default_branch === branch)
    stop("La branche du projet doit être distincte de la branche par défaut.");
  const ref = "/heads/" + branch;
  const head = async (optional = false) => {
    // Une absence est attendue avant la création. Une lecture obligatoire peut
    // suivre la publication de très près, le temps que la référence soit visible.
    const lookup = () => api("/git/ref" + ref, "GET", null, { optional: true });
    let row = await lookup();
    if (!row && optional) return null;
    for (const delay of [150, 450, 1000]) {
      if (row) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
      row = await lookup();
    }
    if (!row)
      stop(
        `Branche « ${branch} » introuvable ou inaccessible dans « ${repo} » (404). Vérifiez le jeton du Worker. Si la branche a été supprimée, restaurez-la sur GitHub.`,
        404,
      );
    if (row.ref !== "refs" + ref || row.object?.type !== "commit") stop("Branche de projet invalide.");
    return sha(row.object.sha);
  };
  const raw = (id, range) => api("/git/blobs/" + sha(id), "GET", null, { raw: true, range });
  const lfs = largeFiles(token, repo, project.sql, check);
  async function upload(body, size, expected, replay, options) {
    if (!Number.isSafeInteger(size) || size < 0 || size > (replay ? 2000000000 : 90 * 1024 * 1024))
      stop("Taille de fichier non prise en charge.", 413);
    if (size >= threshold) return lfs.upload(body, size, expected, putBlob, replay, options);
    return { sha: await putBlob(body, size, expected), size };
  }
  async function putBlob(body, size, expected) {
    if (!Number.isSafeInteger(size) || size < 0 || size > 90 * 1024 * 1024)
      stop("Limite de 90 Mio par fichier.", 413);
    const stream = new FixedLengthStream(first.length + last.length + 4 * Math.ceil(size / 3));
    const [result, hash] = await Promise.all([
      api("/git/blobs", "POST", stream.readable),
      blobBody(body, size, stream.writable, expected),
    ]);
    if (result.sha !== hash) stop("GitHub a renvoyé une empreinte différente.", 502);
    return hash;
  }
  async function verify({ sha: id, size, oid, parts }) {
    if (parts) {
      for (const part of parts) await lfs.verify(part);
      return;
    }
    if (oid) return lfs.verify({ oid, size });
    const file = await raw(id);
    const { writer, digest } = await startBlob(size);
    let count = 0;
    for await (const chunk of file.body) {
      count += chunk.length;
      await writer.write(chunk);
    }
    await writer.close();
    if (count !== size || hex(await digest.digest) !== id)
      stop("La relecture du fichier GitHub ne correspond pas à la source.", 502);
  }
  async function snapshot(commit) {
    const info = await api("/git/commits/" + sha(commit));
    if (info.sha !== commit) stop("Commit GitHub inattendu.");
    const tree = sha(info.tree?.sha);
    const result = await api("/git/trees/" + tree + "?recursive=1");
    if (result.truncated !== false || result.sha !== tree || !Array.isArray(result.tree))
      stop("Inventaire GitHub incomplet.");
    const files = new Map();
    for (const f of result.tree) {
      if (f.type === "tree") continue;
      if (f.type !== "blob" || !["100644", "100755"].includes(f.mode) || !Number.isSafeInteger(f.size))
        stop("Le projet doit contenir uniquement des fichiers ordinaires.");
      if (f.path !== ".gitattributes") gitPath(f.path);
      files.set(f.path, { path: f.path, size: f.size, sha: sha(f.sha) });
    }
    const attr = files.get(".gitattributes");
    if (attr) {
      files.delete(".gitattributes");
      if (attr.size > 4 * 1024 * 1024) stop("Index LFS trop grand.");
      await restoreAttributes(files, await (await raw(attr.sha)).text());
      for (const f of files.values()) if (f.parts) gitPath(f.path);
    }
    return { files, tree, commit, parents: info.parents, hasAttributes: !!attr };
  }
  async function build(
    entries,
    parent = null,
    base = null,
    all = entries,
    hadAttrs = false,
    previous = null,
  ) {
    // Réserver les noms physiques sans écraser un fichier ou un dossier existant.
    const names = new Set(all.map((f) => f.path));
    for (const file of all)
      if (file.parts) {
        for (const part of physical(file)) {
          if (names.has(part.path)) stop("Nom de volume Git LFS déjà utilisé.");
          names.add(part.path);
        }
      }
    for (const name of names) {
      for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1))
        if (names.has(name.slice(0, i))) stop("Conflit entre fichier et dossier GitHub.");
    }
    const changes = entries.filter((e) => !e.remove).flatMap(physical);
    if (previous) {
      const current = new Set(changes.map((f) => f.path));
      for (const old of physical(previous))
        if (!current.has(old.path)) changes.push({ path: old.path, remove: true });
    } else changes.push(...entries.filter((e) => e.remove));
    const tree = changes.map((e) => ({
      path: gitPath(e.path),
      sha: e.remove ? null : sha(e.sha),
      type: "blob",
      mode: "100644",
    }));
    const tracked = all.filter((f) => f.oid || f.parts).sort(comparePaths);
    // Une branche sans fichiers utilisateur démarre avec notre seul index LFS.
    // Ne jamais dépendre de la création d’un arbre vide ou copier la branche par défaut.
    if (tracked.length || !all.length) {
      const data = encode.encode(attributes(tracked));
      if (data.length > 4 * 1024 * 1024) stop("Index LFS trop grand.");
      tree.push({
        path: ".gitattributes",
        sha: await putBlob(new Response(data).body, data.length),
        type: "blob",
        mode: "100644",
      });
    } else if (hadAttrs) tree.push({ path: ".gitattributes", type: "blob", mode: "100644", sha: null });
    const result = await api("/git/trees", "POST", { tree, base_tree: base || undefined });
    const created = await api("/git/commits", "POST", {
      message: "Enregistrement du projet " + project.folder,
      tree: sha(result.sha),
      parents: parent ? [sha(parent)] : [],
    });
    return sha(created.sha);
  }
  async function publish(id, previous = null) {
    if (previous) {
      if ((await head()) !== previous) stop("Le projet a changé sur GitHub. Réessayez.");
      await api("/git/refs" + ref, "PATCH", { sha: sha(id), force: false });
    } else {
      const current = await head(true);
      if (current === id) return;
      if (current) stop("Cette branche existe déjà. Choisissez un autre dossier.");
      const created = await api("/git/refs", "POST", { ref: "refs" + ref, sha: sha(id) });
      // La réponse de création confirme déjà la branche et le commit. Éviter
      // une relecture immédiate qui pourrait encore répondre 404.
      if (created.ref === "refs" + ref && created.object?.type === "commit" && created.object.sha === id)
        return;
    }
    if ((await head()) !== id) stop("La branche GitHub n’a pas pu être confirmée.");
  }
  // L’IA a envoyé un objet LFS hors du Worker. Son empreinte annoncée ne
  // suffit pas : comparer chaque tranche avec les pointeurs encore publiés.
  async function consolidate(path, size, oid) {
    const current = await snapshot(await head());
    const previous = current.files.get(path);
    if (!previous?.parts || previous.size !== size) stop("Le fichier a changé. Regroupement annulé.");
    const response = await lfs.download({ oid, size });
    let index = 0,
      used = 0,
      part = new crypto.DigestStream("SHA-256"),
      writer = part.getWriter();
    const full = new crypto.DigestStream("SHA-256"),
      all = full.getWriter();
    const mismatch = () => stop("Objet Git LFS différent de l’original. Volumes conservés.");
    for await (const bytes of response.body) {
      await all.write(bytes);
      for (let offset = 0; offset < bytes.length;) {
        const expected = previous.parts[index];
        if (!expected) mismatch();
        const length = Math.min(bytes.length - offset, expected.size - used);
        await writer.write(bytes.subarray(offset, offset + length));
        used += length;
        offset += length;
        if (used === expected.size) {
          await writer.close();
          if (hex(await part.digest) !== expected.oid) mismatch();
          used = 0;
          if (++index < previous.parts.length) {
            part = new crypto.DigestStream("SHA-256");
            writer = part.getWriter();
          }
        }
      }
    }
    await all.close();
    if (index !== previous.parts.length || hex(await full.digest) !== oid) mismatch();
    check();
    const data = encode.encode(pointer({ oid, size }));
    const file = { path, oid, size, sha: await putBlob(new Response(data).body, data.length) };
    current.files.set(path, file);
    const commit = await build(
      [file],
      current.commit,
      current.tree,
      [...current.files.values()],
      true,
      previous,
    );
    // Relire l’arbre candidat avant l’unique mise à jour non forcée de la branche.
    const saved = (await snapshot(commit)).files.get(path);
    if (saved?.oid !== oid || saved.size !== size) stop("Pointeur Git LFS non confirmé.");
    await publish(commit, current.commit);
    return commit;
  }
  const uploadPart = (body, size, replay) => lfs.upload(body, size, null, putBlob, replay);
  async function write(path, body, size, expected, replay, verifiedParts) {
    gitPath(path);
    const current = await snapshot(await head());
    const data = verifiedParts
      ? verifiedParts.length === 1
        ? verifiedParts[0]
        : { size, parts: verifiedParts }
      : await upload(body, size, expected, replay);
    const file = { path, ...data };
    const existing = current.files.get(path);
    if (existing && !file.parts && existing.sha === file.sha && existing.oid === file.oid) return;
    // Refuser tout remplacement implicite d’un dossier par un fichier ou inversement.
    for (const key of current.files.keys())
      if (key.startsWith(path + "/") || path.startsWith(key + "/"))
        stop("Conflit entre fichier et dossier.");
    current.files.set(path, file);
    const commit = await build(
      [file],
      current.commit,
      current.tree,
      [...current.files.values()],
      current.hasAttributes,
      existing,
    );
    await publish(commit, current.commit);
  }
  const read = (file, range) =>
    file.parts
      ? lfs.join(file.parts, file.size, range, sliceBody)
      : file.oid
        ? lfs.download(file, range)
        : raw(file.sha, range);
  async function modified(path) {
    const query = new URLSearchParams({ sha: branch, path, per_page: "1" });
    const rows = await api("/commits?" + query);
    return Date.parse(rows[0]?.commit?.committer?.date) || null;
  }
  return { head, read, upload, uploadPart, consolidate, verify, snapshot, build, publish, write, modified };
}

export async function gitRemote(
  env,
  project,
  request,
  check,
  { path, directory, match, cursor, browsing, query, size, sha: expected, wholeBucket, preview },
) {
  const prefix = wholeBucket ? project.folder + "/" : "";
  if ((path && !path.startsWith(prefix)) || (cursor && !cursor.startsWith(prefix + directory)))
    stop("Chemin hors projet.", 403);
  const git = await connectGit(env, project, check);
  if (request.method === "POST") {
    await git.write(
      path.slice(prefix.length),
      size === 0 ? new Response(new Uint8Array()).body : request.body,
      size,
      expected,
      request.replay,
      request.verifiedParts,
    );
    return Response.json({ path, size }, { status: 201 });
  }
  const { files } = await git.snapshot(await git.head());
  if (!path) {
    const folders = new Set(),
      items = [];
    for (const f of files.values()) {
      if (!f.path.startsWith(directory) || (match && !match(f.path.slice(directory.length)))) continue;
      const i = f.path.indexOf("/", directory.length);
      if (browsing && !match && query.get("recursive") !== "1" && i >= 0) {
        const name = f.path.slice(0, i);
        if (!folders.has(name)) items.push({ path: name, folder: true });
        folders.add(name);
      } else
        items.push({ path: prefix + f.path, size: f.size, edited: project.dates?.get(f.path) ?? null });
    }
    items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const rest = cursor ? items.filter((f) => f.path >= cursor) : items;
    const limit = browsing ? 1000 : 100;
    return Response.json({ items: rest.slice(0, limit), next: rest[limit]?.path ?? null });
  }
  const file = files.get(path.slice(prefix.length));
  if (!file) stop("Fichier absent du projet.", 404);
  if (preview)
    return previewRemote(
      async ({ Range } = {}) => sliceBody(await git.read(file, Range), file.size, Range),
      check,
      preview,
      request.headers.get("Range"),
    );
  const response = await git.read(file);
  check();
  return new Response(response.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition":
        "attachment; filename*=UTF-8''" +
        encodeURIComponent(path.split("/").at(-1)).replace(/'/g, "%27"),
    },
  });
}
