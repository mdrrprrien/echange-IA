import { largeFiles, threshold, attributes, restoreAttributes, comparePaths } from "./lfs.js";
import { previewRemote } from "./media.js";

export function stop(message, status = 409) {
  throw Response.json({ error: message }, { status });
}
export const github = (bucket) => bucket?.startsWith("github:");
export const branchName = (folder) => "projet-" + folder;
export function repository(env) {
  const name = env.GITHUB_REPOSITORY?.trim();
  if (
    !env.GITHUB_TOKEN?.trim() ||
    !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(name || "") ||
    /\/\.{1,2}$/.test(name)
  )
    stop("Configurez GITHUB_REPOSITORY (propriétaire/dépôt) et GITHUB_TOKEN dans le Worker.");
  return name;
}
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
  const repo = repository(env);
  if (project.bucket !== "github:" + repo) stop("Le dépôt configuré ne correspond plus au projet.");
  const branch = branchName(project.folder);
  const ref = "/heads/" + branch;
  async function api(route, method = "GET", data, options = {}) {
    check();
    const headers = {
      Authorization: "Bearer " + env.GITHUB_TOKEN.trim(),
      "User-Agent": "Echange-IA/1.0",
      Accept: options.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "Cache-Control": "no-cache",
    };
    if (options.range) headers.Range = options.range;
    if (data) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await fetch("https://api.github.com/repos/" + repo + route, {
        method,
        headers,
        body: data == null ? undefined : data instanceof ReadableStream ? data : JSON.stringify(data),
        redirect: "manual",
        signal: AbortSignal.timeout(120000),
      });
    } catch {
      stop("GitHub inaccessible. Réessayez.", 502);
    }
    check();
    if (!response.ok) {
      await response.body?.cancel();
      if (options.optional && response.status === 404) return null;
      if (options.allowEmpty && response.status === 422) return null;
      stop(
        "GitHub a refusé la requête (" +
          response.status +
          "). Vérifiez le dépôt, les droits Contents, la branche et les quotas.",
        response.status === 404 ? 404 : 409,
      );
    }
    return options.raw ? response : response.json();
  }
  const meta = await api("");
  if (
    meta.private !== true ||
    meta.full_name?.toLowerCase() !== repo.toLowerCase() ||
    meta.archived ||
    !meta.default_branch ||
    meta.default_branch === branch
  )
    stop(
      "Utilisez un dépôt privé initialisé et une branche de projet distincte de la branche par défaut.",
    );
  const head = async (optional = false) => {
    const row = await api("/git/ref" + ref, "GET", null, { optional });
    if (!row) return null;
    if (row.ref !== "refs" + ref || row.object?.type !== "commit") stop("Branche de projet invalide.");
    return sha(row.object.sha);
  };
  const raw = (id, range) => api("/git/blobs/" + sha(id), "GET", null, { raw: true, range });
  const lfs = largeFiles(env, repo, project.sql, check);
  async function upload(body, size, expected, replay) {
    if (!Number.isSafeInteger(size) || size < 0 || size > (replay ? 2000000000 : 90 * 1024 * 1024))
      stop("Taille de fichier non prise en charge.", 413);
    if (size >= threshold) return lfs.upload(body, size, expected, putBlob, replay);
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
  async function verify({ sha: id, size, oid }) {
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
    }
    return { files, tree, commit, parents: info.parents, hasAttributes: !!attr };
  }
  async function build(entries, parent = null, base = null, all = entries, hadAttrs = false) {
    const tree = entries.map((e) => ({
      path: gitPath(e.path),
      sha: sha(e.sha),
      type: "blob",
      mode: "100644",
    }));
    const tracked = all.filter((f) => f.oid).sort(comparePaths);
    if (tracked.length) {
      const data = encode.encode(attributes(tracked));
      if (data.length > 4 * 1024 * 1024) stop("Index LFS trop grand.");
      tree.push({
        path: ".gitattributes",
        sha: await putBlob(new Response(data).body, data.length),
        type: "blob",
        mode: "100644",
      });
    } else if (hadAttrs) tree.push({ path: ".gitattributes", type: "blob", mode: "100644", sha: null });
    let result = await api(
      "/git/trees",
      "POST",
      { tree, base_tree: base || undefined },
      { allowEmpty: !tree.length },
    );
    if (!result && !tree.length) {
      // Certaines versions refusent une liste vide. Retirer un fichier d'un arbre non publié.
      const seed = await api("/git/trees", "POST", {
        tree: [{ path: "init", content: "", mode: "100644", type: "blob" }],
      });
      result = await api("/git/trees", "POST", {
        base_tree: sha(seed.sha),
        tree: [{ path: "init", sha: null, mode: "100644", type: "blob" }],
      });
    }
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
      await api("/git/refs", "POST", { ref: "refs" + ref, sha: sha(id) });
    }
    if ((await head()) !== id) stop("La branche GitHub n’a pas pu être confirmée.");
  }
  async function write(path, body, size, expected) {
    gitPath(path);
    const current = await snapshot(await head());
    const file = { path, ...(await upload(body, size, expected)) };
    const existing = current.files.get(path);
    if (existing?.sha === file.sha && existing.oid === file.oid) return;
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
    );
    await publish(commit, current.commit);
  }
  const read = (file, range) => (file.oid ? lfs.download(file, range) : raw(file.sha, range));
  return { head, read, upload, verify, snapshot, build, publish, write };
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
    await git.write(path.slice(prefix.length), request.body, size, expected);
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
