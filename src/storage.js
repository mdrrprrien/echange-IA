// Les agents ne voient ni les URL d’envoi B2, ni les clés, ni les jetons temporaires.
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
async function send(address, opts) {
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
    response = await fetch(url, { ...opts, redirect: "manual", signal: AbortSignal.timeout(120000) });
  } catch {
    error("Connexion B2 impossible.", 502);
  }
  if (!response.ok) {
    response.body?.cancel().catch(() => {});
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
export async function connectB2(env, { bucket, alias, folder }) {
  const key = env["B2_KEY_" + alias],
    id = env["B2_ID_" + alias];
  if (!key || !id)
    error("Secrets B2_ID_" + alias + " et B2_KEY_" + alias + " requis dans le Worker.", 409);
  const auth = await (
    await send("https://api.backblazeb2.com/b2api/v4/b2_authorize_account", {
      headers: { Authorization: "Basic " + btoa(id + ":" + key) },
    })
  ).json();
  const { allowed, apiUrl, downloadUrl } = auth.apiInfo.storageApi;
  const prefix = folder + "/";
  if (
    allowed.buckets?.length !== 1 ||
    allowed.buckets[0].name !== bucket ||
    allowed.namePrefix !== prefix ||
    !["readFiles", "listFiles", "writeFiles", "listBuckets"].every((c) =>
      allowed.capabilities.includes(c),
    )
  )
    error(
      "Limitez la clé à ce seul bucket et au préfixe exact " +
        prefix +
        " avec accès en lecture, liste et écriture.",
      409,
    );
  const bucketId = allowed.buckets[0].id;
  const headers = { Authorization: auth.authorizationToken };
  const call = async (name, args = {}) =>
    (
      await send(apiUrl + "/b2api/v4/b2_" + name, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ bucketId, ...args }),
      })
    ).json();
  const info = await call("list_buckets", { accountId: auth.accountId });
  if (!info.buckets.some((b) => b.bucketId === bucketId && b.bucketType === "allPrivate"))
    error("Un bucket B2 privé est obligatoire.", 409);
  return { prefix, headers, call, downloadUrl };
}
export async function remote(env, project, request, url, check) {
  const query = url.searchParams;
  const path = query.has("path") ? relativePath(query.get("path")) : null;
  const cursor = query.has("cursor") ? relativePath(query.get("cursor")) : null;
  const size = Number(request.headers.get("content-length"));
  const sha = request.headers.get("X-Content-Sha1");
  if (request.method === "POST") {
    if (
      !path ||
      !request.body ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      !sha ||
      !/^[a-f0-9]{40}$/.test(sha)
    )
      error("Chemin, taille et empreinte SHA-1 requis.");
    if (size > 90 * 1024 * 1024) error("Limite B2 de 90 Mio par fichier.", 413);
  }
  const { prefix, headers, call, downloadUrl } = await connectB2(env, project);
  check();
  if (!path) {
    const data = await call("list_file_names", {
      prefix,
      maxFileCount: 100,
      ...(cursor ? { startFileName: prefix + cursor } : {}),
    });
    check();
    const items = data.files
      .filter((f) => f.fileName.startsWith(prefix) && !f.fileName.endsWith("/"))
      .map((f) => ({
        path: f.fileName.slice(prefix.length),
        size: f.contentLength,
        edited: f.uploadTimestamp,
      }));
    const next = data.nextFileName?.startsWith(prefix) ? data.nextFileName.slice(prefix.length) : null;
    return Response.json({ items, next });
  }
  const name = encode(prefix + path);
  if (request.method === "GET") {
    const file = await send(downloadUrl + "/file/" + project.bucket + "/" + name, { headers });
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
  const upload = await call("get_upload_url");
  check();
  const stream = new FixedLengthStream(size);
  const [result] = await Promise.all([
    send(upload.uploadUrl, {
      method: "POST",
      headers: {
        Authorization: upload.authorizationToken,
        "X-Bz-File-Name": name,
        "X-Bz-Content-Sha1": sha,
        "Content-Type": "application/octet-stream",
      },
      body: stream.readable,
    }),
    request.body.pipeTo(stream.writable),
  ]);
  const file = await result.json();
  if (file.fileName !== prefix + path || file.contentSha1 !== sha)
    error("Vérification B2 impossible.", 502);
  return Response.json({ path, size }, { status: 201 });
}
