import { connectGit, github, gitRemote, gitPath } from "./github.js";
import { previewRemote } from "./media.js";
import { AwsClient } from "aws4fetch";
import { seal, unseal } from "./tokens.js";

// Seul le démarrage de Cerveau peut exposer une session native B2 temporaire.
function error(message, status = 400) {
  throw Response.json({ error: message }, { status });
}
const encode = (path) => path.split("/").map(encodeURIComponent).join("/");
export function relativePath(value) {
  if (
    typeof value !== "string" ||
    new TextEncoder().encode(value).length > 850 ||
    value
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part !== part.trim() ||
          /[\\%:?#\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(part),
      )
  )
    error("Chemin relatif invalide.");
  return value;
}
async function send(address, opts, invalidate) {
  const url = new URL(address);
  if (
    url.protocol !== "https:" ||
    !/(^|\.)backblaze(b2)?\.com$/.test(url.hostname) ||
    url.port ||
    url.username ||
    url.password
  )
    error("Hôte B2 invalide.", 502);
  let response;
  try {
    response = await fetch(url, { ...opts, redirect: "manual", signal: AbortSignal.timeout(url.pathname.endsWith("/b2_download_file_by_id") || opts.headers?.["X-Bz-File-Name"] ? 600000 : 120000) });
  } catch {
    error("Connexion B2 impossible.", 502);
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) invalidate?.();
    // Une coupure après le DELETE peut laisser une version déjà retirée.
    // Seule la réponse explicite de B2 autorise ce contrôle de reprise.
    if (response.status === 400 && url.pathname.endsWith("/b2_delete_file_version")) {
      const problem = await response.json().catch(() => null);
      if (problem?.code === "file_not_present") return null;
      error("Suppression de version refusée par B2.", 409);
    }
    response.body?.cancel().catch(() => {});
    if (response.status === 401 && url.pathname.endsWith("/b2_authorize_account"))
      error("Backblaze a refusé le keyID ou l’applicationKey. Vérifiez la paire et sa date d’expiration.", 409);
    if (response.status === 403)
      error("Backblaze a refusé la requête (403). Vérifiez les plafonds de transactions et les droits de la clé avant de reprendre.", 403);
    if (response.status === 404) error("Objet B2 introuvable.", 404);
    error(
      "Backblaze B2 a refusé la requête (" +
        response.status +
        "). Vérifiez les clés, le préfixe et les quotas.",
      502,
    );
  }
  return response;
}
// Seuls les endpoints régionaux Backblaze sont acceptés, sans bucket ni chemin.
export function endpointUrl(value) {
  const match = /^(?:https:\/\/)?(s3\.[a-z0-9-]+\.backblazeb2\.com)\/?$/i.exec(value.trim());
  if (!match) error("Endpoint S3 attendu, par exemple s3.us-west-004.backblazeb2.com.");
  return "https://" + match[1].toLowerCase();
}

export function credentialScope({ bucket, folder, endpoint }) {
  return JSON.stringify([bucket, folder, endpoint]);
}

export async function saveCredentials(env, config) {
  const { keyId, applicationKey } = config;
  return seal(env, credentialScope(config), "B2", JSON.stringify({ keyId, applicationKey }));
}

export async function loadCredentials(env, config, stored) {
  return JSON.parse(await unseal(env, credentialScope(config), "B2", stored));
}

// Cache borné du Durable Object, sans persistance des sessions B2. Le test de
// configuration et la remise d’un token natif à Cerveau restent indépendants.
export async function connectB2(env, config, fresh = false) {
  const { sessions, bucket, folder, endpoint, alias, keyId, applicationKey } = config;
  if (!sessions) return openB2(env, config);
  const credentials = [bucket, folder, endpoint, alias ? env["B2_ID_" + alias] : keyId,
    alias ? env["B2_KEY_" + alias] : applicationKey];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(credentials)));
  const scope = new Uint8Array(digest).join("-");
  const now = Date.now();
  for (const [k,v] of sessions) if (v.until <= now) sessions.delete(k);
  if (!fresh && sessions.has(scope)) return sessions.get(scope).connection;
  if (sessions.size >= 24) sessions.delete(sessions.keys().next().value);
  const entry = { until: now + 300000 };
  const invalidate = () => {
    if (sessions.get(scope) === entry) sessions.delete(scope);
  };
  entry.connection = openB2(env, config, invalidate).catch(err => {
    invalidate();
    throw err;
  });
  sessions.set(scope, entry);
  return entry.connection;
}

async function openB2(env, { bucket, alias, folder, endpoint, keyId, applicationKey }, invalidate) {
  const request = (url, opts) => send(url, opts, invalidate);
  const key = alias ? env["B2_KEY_" + alias] : applicationKey;
  const id = alias ? env["B2_ID_" + alias] : keyId;
  if (!key || !id)
    error("Renseignez le keyID et l’applicationKey Backblaze du projet.", 409);
  const auth = await (
    await request("https://api.backblazeb2.com/b2api/v4/b2_authorize_account", {
      headers: { Authorization: "Basic " + btoa(id + ":" + key) },
    })
  ).json();
  const { allowed, apiUrl, downloadUrl, s3ApiUrl } = auth.apiInfo.storageApi;
  if (endpoint && (!s3ApiUrl || endpointUrl(s3ApiUrl) !== endpoint))
    error("L’endpoint S3 ne correspond pas à la région de cette clé Backblaze.", 409);
  // Racine par défaut du tableau de bord et de /api/storage.
  const prefix = folder + "/";
  if (allowed.buckets?.length !== 1)
    error("Utilisez une clé dédiée à un seul bucket. Elle peut couvrir tous ses dossiers.", 409);
  if (allowed.buckets[0].name !== bucket)
    error("Le nom du bucket ne correspond pas à celui autorisé par cette clé.", 409);
  if (allowed.namePrefix != null && !prefix.startsWith(allowed.namePrefix))
    error(
      "Le préfixe de cette clé exclut « " + prefix + " ». Utilisez une clé couvrant ce dossier ou tout le bucket.",
      409,
    );
  const missing = ["readFiles", "listFiles", "writeFiles", "listBuckets"].filter(
    (capability) => !allowed.capabilities.includes(capability),
  );
  if (missing.length)
    error("Autorisations Backblaze manquantes pour cette clé (" + missing.join(", ") + ").", 409);
  const bucketId = allowed.buckets[0].id;
  const headers = { Authorization: auth.authorizationToken };
  const call = async (name, args = {}) =>
    (
      await request(apiUrl + "/b2api/v4/b2_" + name, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ bucketId, ...args }),
      })
    ).json();
  const info = await call("list_buckets", { accountId: auth.accountId });
  if (!info.buckets.some((b) => b.bucketId === bucketId && b.bucketType === "allPrivate"))
    error("Un bucket B2 privé est obligatoire.", 409);
  // Aucune signature n’est envoyée avant le contrôle de l’hôte, du bucket et du préfixe.
  const s3 = endpoint && new AwsClient({
    service: "s3",
    region: new URL(endpoint).hostname.split(".")[1],
    accessKeyId: id,
    secretAccessKey: key,
  });
  const readS3 = s3 && (async (suffix, headers) => {
    const signed = await s3.sign(endpoint + "/" + bucket + suffix, { headers });
    return request(signed.url, { headers: signed.headers });
  });
  // Une session native hérite de TOUS les droits de la clé. Ne pas déléguer
  // les permissions sur les autres buckets, les clés du compte ou les groupes.
  const scoped = allowed.capabilities.every(c => [
    "listBuckets", "readBuckets", "listFiles", "readFiles", "writeFiles", "deleteFiles",
    "shareFiles", "readBucketEncryption", "readBucketNotifications", "readBucketRetentions",
    "readFileRetentions", "readFileLegalHolds", "writeFileRetentions", "writeFileLegalHolds",
    "writeBucketEncryption", "writeBucketNotifications", "writeBucketRetentions",
    "readBucketReplications", "writeBucketReplications", "writeBuckets", "bypassGovernance",
  ].includes(c)) && !auth.apiInfo.groupsApi?.capabilities?.length;
  const keyPrefix = allowed.namePrefix || "";
  const access = {
    bucket, bucketId, keyPrefix, projectPrefix: prefix, capabilities: allowed.capabilities,
    native: scoped ? { apiUrl, downloadUrl, authorizationToken: auth.authorizationToken } : null,
    root: "/api/bucket", project: "/api/storage",
  };
  // Copies et déplacements du projet par identifiant de version.
  const readVersion = async fileId => {
    const response = await request(downloadUrl + "/b2api/v4/b2_download_file_by_id?fileId=" +
      encodeURIComponent(fileId), { headers });
    if (response.headers.get("X-Bz-File-Id") !== fileId) {
      await response.body?.cancel();
      error("Version B2 inattendue. Déplacement interrompu.", 409);
    }
    return response;
  };
  const deleteVersion = async (fileName, fileId) => {
    if (!fileName.startsWith(prefix) || !fileId) error("Version hors projet.", 403);
    const res = await request(apiUrl + "/b2api/v4/b2_delete_file_version", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ fileName, fileId }),
    });
    if (!res) {
      const page = await call("list_file_versions", {
        prefix: fileName, startFileName: fileName, startFileId: fileId, maxFileCount: 1,
      });
      if (!Array.isArray(page.files) || page.nextFileName === undefined ||
          page.files.some(f => f.fileId === fileId))
        error("Absence de la version B2 non confirmée.", 409);
      return;
    }
    const removed = await res.json();
    if (removed.fileName !== fileName || removed.fileId !== fileId)
      error("Suppression B2 non confirmée.", 502);
  };
  const readName = (name, extra = {}) =>
    request(downloadUrl + "/file/" + bucket + "/" + name, { headers: { ...headers, ...extra } });
  // Un chemin connu se vérifie par HEAD, sans énumérer le dossier (classe C).
  const stat = async path => {
    const name = prefix + relativePath(path);
    let response;
    try {
      response = await request(downloadUrl + "/file/" + bucket + "/" + encode(name), { method: "HEAD", headers });
    } catch (e) {
      if (e instanceof Response && e.status === 404) return null;
      throw e;
    }
    const h = response.headers;
    const fileId = h.get("X-Bz-File-Id"), contentLength = Number(h.get("Content-Length"));
    if (!fileId || !h.has("Content-Length") || !Number.isSafeInteger(contentLength) || contentLength < 0 ||
        decodeURIComponent((h.get("X-Bz-File-Name") ?? "").replaceAll("+", " ")) !== name)
      error("Métadonnées de la version B2 non confirmées.", 502);
    return { fileId, contentLength, edited: Number(h.get("X-Bz-Upload-Timestamp")) || Date.parse(h.get("Last-Modified")) || null, contentSha1: h.get("X-Bz-Content-Sha1") };
  };
  return { prefix, call, readName, readS3, access, readVersion, deleteVersion, stat };
}

// B2 accepte l’empreinte en fin de flux. Les agents peuvent poster les octets
// tels quels, y compris les vidéos, sans calcul préalable ni copie intégrale.
async function appendChecksum(body, output) {
  const digest = new crypto.DigestStream("SHA-1");
  const hashWriter = digest.getWriter(), writer = output.getWriter();
  try {
    for await (const chunk of body) {
      await hashWriter.write(chunk);
      await writer.write(chunk);
    }
    await hashWriter.close();
    const hash = Array.from(new Uint8Array(await digest.digest), b => b.toString(16).padStart(2, "0")).join("");
    await writer.write(new TextEncoder().encode(hash));
    await writer.close();
    return hash;
  } catch (e) {
    await Promise.allSettled([writer.abort(e), hashWriter.abort(e)]);
    throw e;
  }
}
// Même recherche littérale pour les pièces du fil et les objets B2.
export function fileSearch(value) {
  const fold = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  if (value && value.length > 200) error("Recherche limitée à 200 caractères.");
  const term = fold(value?.trim() || "");
  return term ? (s) => fold(s).includes(term) : null;
}

async function listDirectory(call, check, root, directory, match, cursor) {
  const prefix = root + directory;
  if (cursor && !cursor.startsWith(directory)) error("Curseur hors du dossier.", 403);
  const data = await call("list_file_names", {
    prefix,
    maxFileCount: 1000,
    ...(match ? {} : { delimiter: "/" }),
    ...(cursor ? { startFileName: root + cursor } : {}),
  });
  check();
  const items = [];
  const folders = new Set();
  for (const f of data.files) {
    if (!f.fileName.startsWith(prefix)) continue;
    const relative = f.fileName.slice(prefix.length);
    if (!relative) continue;
    const slash = relative.indexOf("/");
    if (!match && slash !== -1) {
      const name = relative.slice(0, slash);
      if (name && !folders.has(name)) items.push({ path: directory + name, folder: true });
      folders.add(name);
    } else if (!relative.endsWith("/") && (!match || match(relative))) {
      items.push({ path: directory + relative, size: f.contentLength, edited: f.uploadTimestamp });
    }
  }
  const next = data.nextFileName?.startsWith(prefix) ? data.nextFileName.slice(root.length) : null;
  if (next && next === cursor) error("Pagination B2 interrompue. Actualisez le dossier.", 502);
  return Response.json({ items, next });
}

export async function remote(env, project, request, url, check, wholeBucket = false, preview = null) {
  const query = url.searchParams;
  const path = query.has("path") ? relativePath(query.get("path")) : null;
  const browsing = url.pathname === "/admin/storage" && request.method === "GET" && !path && query.has("dir");
  const directory = browsing && query.get("dir") ? relativePath(query.get("dir")) + "/" : "";
  const match = browsing ? fileSearch(query.get("q")) : null;
  // En mode dossier le curseur B2 peut désigner un préfixe terminé par /.
  // C’est une clé de tri opaque, jamais un chemin de lecture ou d’écriture.
  const cursor = browsing ? query.get("cursor") : query.has("cursor") ? relativePath(query.get("cursor")) : null;
  if (browsing && cursor && cursor.length > 1024) error("Curseur trop long.");
  const size = Number(request.headers.get("content-length"));
  const sha = request.headers.get("X-Content-Sha1");
  if (request.method === "POST") {
    const empty = size === 0 && sha === "da39a3ee5e6b4b0d3255bfef95601890afd80709" &&
      url.pathname === "/admin/storage";
    if (
      !path ||
      (!request.body && !request.verifiedParts && !empty) ||
      !Number.isSafeInteger(size) ||
      (size <= 0 && !empty) ||
      (sha !== null && !/^[a-f0-9]{40}$/.test(sha))
    )
      error("Chemin et taille requis. Vérifiez aussi l’empreinte SHA-1 si vous la fournissez.");
    if (size > 90 * 1024 * 1024 && !request.replay) error("Utilisez l’envoi par blocs au-delà de 90 Mio.", 413);
  }
  if (github(project.bucket))
    return gitRemote(env, project, request, check, {
      path,
      directory,
      match,
      cursor,
      browsing,
      query,
      size,
      sha,
      wholeBucket,
      preview,
    });
  const { prefix: folder, call, readName, readS3, access } = await connectB2(env, project);
  const prefix = wholeBucket ? "" : folder;
  const scope = wholeBucket && !project.shared ? access.keyPrefix : folder;
  if ((path && !(prefix + path).startsWith(scope)) || (cursor && !(prefix + cursor).startsWith(scope)))
    error("Ce chemin dépasse le dossier autorisé sur B2.", 403);
  check();
  if (browsing) {
    const filter = match ?? (query.get("recursive") === "1" ? () => true : null);
    return listDirectory(call, check, folder, directory, filter, cursor);
  }
  if (!path) {
    const data = await call("list_file_names", {
      prefix: scope,
      maxFileCount: 1000,
      ...(cursor ? { startFileName: prefix + cursor } : {}),
    });
    check();
    const items = data.files
      .filter((f) => f.fileName.startsWith(scope) && !f.fileName.endsWith("/"))
      .map((f) => ({
        path: f.fileName.slice(prefix.length),
        size: f.contentLength,
        edited: f.uploadTimestamp,
      }));
    const next = data.nextFileName?.startsWith(scope) ? data.nextFileName.slice(prefix.length) : null;
    return Response.json({ items, next });
  }
  const name = encode(prefix + path);
  if (request.method === "GET") {
    const read = (extra = {}) => readS3
      ? readS3("/" + name, extra)
      : readName(name, extra);
    if (preview) return previewRemote(read, check, preview, request.headers.get("Range"));
    const file = await read();
    check();
    return new Response(file.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition":
          "attachment; filename*=UTF-8''" +
          encodeURIComponent(path.split("/").at(-1)).replace(/'/g, "%27"),
      },
    });
  }
  if (!size) return uploadFile(call, check, prefix, path, new Response(new Uint8Array()).body, 0, null);
  return uploadFile(call, check, prefix, path, request.body, size, sha);
}

export async function uploadFile(call, check, prefix, path, body, size, sha, receipt = false) {
  const name = encode(prefix + path);
  const upload = await call("get_upload_url");
  check();
  const stream = new FixedLengthStream(size + (sha ? 0 : 40));
  const [result, computed] = await Promise.all([
    send(upload.uploadUrl, {
      method: "POST",
      headers: {
        Authorization: upload.authorizationToken,
        "X-Bz-File-Name": name,
        "X-Bz-Content-Sha1": sha || "hex_digits_at_end",
        "Content-Type": "application/octet-stream",
      },
      body: stream.readable,
    }),
    sha ? body.pipeTo(stream.writable) : appendChecksum(body, stream.writable),
  ]);
  const file = await result.json();
  if (file.fileName !== prefix + path || file.contentSha1 !== (sha || computed))
    error("Vérification B2 impossible.", 502);
  if (receipt) return file;
  return Response.json({ path, size }, { status: 201 });
}

// Les clés des deux projets peuvent appartenir à des comptes différents.
// Ne jamais exposer de lien vers le dossier source dans la nouvelle conversation.
export async function copyObject(env, from, to, path, check) {
  relativePath(path);
  if (github(from.bucket) || github(to.bucket)) {
    let file, read;
    if (github(from.bucket)) {
      const git = await connectGit(env, from, check);
      file = (await git.snapshot(await git.head())).files.get(path);
      read = () => git.read(file);
    } else {
      const source = await connectB2(env, from);
      const f = await source.stat(path);
      if (f) file = { size: f.contentLength, hash: f.contentSha1 };
      read = () => source.readVersion(f.fileId);
    }
    check();
    if (!file) error("Fichier source absent.", 404);
    if (github(to.bucket)) {
      gitPath(path);
      if (github(from.bucket)) return file;
      const git = await connectGit(env, to, check);
      const expected = /^[a-f0-9]{40}$/.test(file.hash) ? file.hash : null;
      const uploaded = await git.upload((await read()).body, file.size, expected, read);
      return { path, ...uploaded };
    } else {
      if (file.size > 90 * 1024 * 1024) error("Fichier trop volumineux.", 413);
      const target = await connectB2(env, to);
      if (await target.stat(path))
        error("Un fichier existe déjà à cet emplacement.", 409);
      const fileResponse = await read();
      check();
      await uploadFile(target.call, check, target.prefix, path, fileResponse.body, file.size, null);
    }
    return;
  }
  const source = await connectB2(env, from);
  check();
  const destination = await connectB2(env, to);
  check();
  const file = await source.stat(path);
  check();
  if (!file) error("Objet absent du dossier source.", 404);
  const size = file.contentLength;
  if (!Number.isSafeInteger(size) || size < 0 || size > 90 * 1024 * 1024)
    error("Limite de 90 Mio par fichier.", 413);
  const existing = await destination.stat(path);
  check();
  if (existing) {
    // Une reprise après une coupure ne doit pas remplacer un fichier différent.
    if (/^[a-f0-9]{40}$/.test(file.contentSha1) && existing.contentSha1 === file.contentSha1 &&
        existing.contentLength === size) return;
    error("Un fichier existe déjà à cet emplacement.", 409);
  }
  // Lire précisément la version dont on vient de contrôler les métadonnées.
  const response = await source.readVersion(file.fileId);
  check();
  await uploadFile(destination.call, check, destination.prefix, path, response.body, size, null);
}
