const enc = new TextEncoder();
const format = "application/vnd.git-lfs+json";
export const threshold = 10 * 1024 * 1024;
const pointer = ({ oid, size }) =>
  "version https://git-lfs.github.com/spec/v1\noid sha256:" + oid + "\nsize " + size + "\n";
const hex = (data) => Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, "0")).join("");
function fail(message) {
  throw Response.json({ error: message }, { status: 409 });
}

async function action(method, a, body, range) {
  if (!a?.href) fail("Action Git LFS manquante.");
  const url = new URL(a.href);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !/(^|\.)(github\.com|githubusercontent\.com|amazonaws\.com|githubassets\.com|blob\.core\.windows\.net)$/i.test(
      url.hostname,
    )
  )
    fail("Adresse de transfert Git LFS refusée.");
  // Les URL signées n’héritent jamais du jeton GitHub envoyé à l’API batch.
  const headers = new Headers(a.header || {});
  if (!headers.has("User-Agent")) headers.set("User-Agent", "Echange-IA/1.0");
  if (range) headers.set("Range", range);
  if (method === "POST") headers.set("Content-Type", format);
  const r = await fetch(url, {
    method,
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(600000),
  });
  if (!r.ok) {
    await r.body?.cancel();
    fail("Transfert Git LFS refusé (" + r.status + "). Vérifiez les droits et quotas.");
  }
  return r;
}

export function largeFiles(token, repo, sql, check) {
  async function batch(operation, { oid, size }) {
    check();
    const res = await fetch("https://github.com/" + repo + ".git/info/lfs/objects/batch", {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
      headers: {
        Accept: format,
        "Content-Type": format,
        "User-Agent": "Echange-IA/1.0",
        Authorization: "Basic " + btoa("x-access-token:" + token),
      },
      body: JSON.stringify({ operation, transfers: ["basic"], objects: [{ oid, size }] }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      fail("Git LFS inaccessible (" + res.status + "). Vérifiez la clé, le dépôt et les quotas.");
    }
    const data = await res.json(),
      item = data.objects?.[0];
    if (
      item?.error ||
      item?.oid !== oid ||
      item.size !== size ||
      (data.transfer && data.transfer !== "basic")
    )
      fail("Objet Git LFS indisponible.");
    check();
    return item.actions || {};
  }
  async function download(file, range) {
    const actions = await batch("download", file);
    return action("GET", actions.download, undefined, range);
  }
  async function verify(file) {
    const response = await download(file);
    const digest = new crypto.DigestStream("SHA-256");
    let count = 0;
    await response.body
      .pipeThrough(
        new TransformStream({
          transform(chunk, c) {
            count += chunk.byteLength;
            c.enqueue(chunk);
          },
        }),
      )
      .pipeTo(digest);
    if (count !== file.size || hex(await digest.digest) !== file.oid)
      fail("Le contenu relu dans Git LFS diffère du fichier source.");
    check();
  }
  async function upload(body, size, expected, putBlob, replay, { deferVerification = false } = {}) {
    // LFS exige l’empreinte avant la requête. Une version B2 est immuable et
    // peut être relue. Seuls les envois directs nécessitent un tampon SQLite.
    const ticket = crypto.randomUUID();
    const digest = new crypto.DigestStream("SHA-256"),
      writer = digest.getWriter();
    const source = expected && new crypto.DigestStream("SHA-1"),
      hash = source && source.getWriter();
    let count = 0,
      blocks = 0;
    try {
      const block = new Uint8Array(512 * 1024);
      let used = 0;
      const flush = () => {
        sql.exec(
          "INSERT INTO git_buffer VALUES(?,?,?,?)",
          ticket,
          blocks++,
          Date.now(),
          block.slice(0, used).buffer,
        );
        used = 0;
      };
      for await (const chunk of body) {
        count += chunk.length;
        if (count > size) fail("Taille du fichier incohérente.");
        await writer.write(chunk);
        if (hash) await hash.write(chunk);
        if (replay) continue;
        for (let i = 0; i < chunk.length;) {
          const n = Math.min(block.length - used, chunk.length - i);
          block.set(chunk.subarray(i, i + n), used);
          used += n;
          i += n;
          if (used === block.length) flush();
        }
      }
      if (used) flush();
      if (count !== size) fail("Fichier incomplet.");
      if (hash) {
        await hash.close();
        if (hex(await source.digest) !== expected) fail("Empreinte source incorrecte.");
      }
      await writer.close();
      const file = { oid: hex(await digest.digest), size };
      const actions = await batch("upload", file);
      if (actions.upload) {
        const stream = new FixedLengthStream(size);
        const pump = async () => {
          if (replay) {
            try {
              const response = await replay();
              return await response.body.pipeTo(stream.writable);
            } catch (e) {
              await stream.writable.abort(e).catch(() => {});
              throw e;
            }
          }
          const w = stream.writable.getWriter();
          try {
            for (let i = 0; i < blocks; i++) {
              const { data } = sql
                .exec("SELECT data FROM git_buffer WHERE ticket=? AND seq=?", ticket, i)
                .one();
              await w.write(new Uint8Array(data));
            }
            await w.close();
          } catch (e) {
            await w.abort(e).catch(() => {});
            throw e;
          }
        };
        const [result] = await Promise.all([action("PUT", actions.upload, stream.readable), pump()]);
        await result.body?.cancel();
        if (actions.verify)
          await (await action("POST", actions.verify, JSON.stringify(file))).body?.cancel();
      }
      // Seul le déplacement relit le contenu dans sa file de vérification avant publication.
      if (!deferVerification) await verify(file);
      const data = enc.encode(pointer(file));
      return { ...file, sha: await putBlob(new Response(data).body, data.length) };
    } finally {
      if (!replay) sql.exec("DELETE FROM git_buffer WHERE ticket=?", ticket);
    }
  }
  return { upload, download, verify };
}

// Les chemins sont littéraux, y compris les espaces et les caractères de glob.
export function attributes(files) {
  let text = "# Échange IA · Git LFS\n";
  for (const { path, oid, size } of files) {
    if (!oid) continue;
    const pattern = "/" + path.replace(/[*?[\]]/g, (c) => "\\" + c);
    text +=
      "# " +
      JSON.stringify([path, oid, size]) +
      "\n" +
      JSON.stringify(pattern) +
      " filter=lfs diff=lfs merge=lfs -text\n";
  }
  return text;
}
export async function restoreAttributes(files, text) {
  for (const line of text.split("\n")) {
    if (!line.startsWith("# [")) continue;
    const [path, oid, size] = JSON.parse(line.slice(2)),
      file = files.get(path);
    if (!file || file.oid || !/^([a-f0-9]{64})$/.test(oid) || !Number.isSafeInteger(size) || size < 0)
      fail("Index LFS invalide.");
    const data = pointer({ oid, size });
    if (
      file.sha !==
      hex(await crypto.subtle.digest("SHA-1", enc.encode("blob " + data.length + "\0" + data)))
    )
      fail("Pointeur LFS incohérent.");
    Object.assign(file, { oid, size });
  }
  if (attributes([...files.values()].filter((f) => f.oid).sort(comparePaths)) !== text)
    fail("Attributs Git LFS modifiés hors du Worker.");
}
export const comparePaths = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
