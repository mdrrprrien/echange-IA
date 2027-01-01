const enc = new TextEncoder();
const format = "application/vnd.git-lfs+json";
export const threshold = 10 * 1024 * 1024;
export const pointer = ({ oid, size }) =>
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
    if (r.status === 413)
      throw Response.json({ error: "Git LFS refuse la taille du bloc envoyé (413)." }, { status: 413 });
    const stage = method === "GET" ? "la relecture" : method === "PUT" ? "l’envoi" : "la validation";
    fail("Git LFS a refusé " + stage + " (" + r.status + "). Vérifiez les droits et quotas.");
  }
  return r;
}

export function largeFiles(token, repo, sql, check) {
  async function batchMany(operation, files) {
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
      body: JSON.stringify({
        operation,
        transfers: ["basic"],
        objects: files.map(({ oid, size }) => ({ oid, size })),
      }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      fail("Git LFS inaccessible (" + res.status + "). Vérifiez la clé, le dépôt et les quotas.");
    }
    const data = await res.json();
    if (!Array.isArray(data.objects) || (data.transfer && data.transfer !== "basic"))
      fail("Réponse Git LFS invalide.");
    check();
    return files.map(({ oid, size }) => {
      const item = data.objects.find((o) => o.oid === oid && o.size === size);
      if (!item || item.error) fail("Objet Git LFS indisponible.");
      return item.actions || {};
    });
  }
  async function batch(operation, file) {
    return (await batchMany(operation, [file]))[0];
  }
  // Une seule demande d’URL pour toutes les parties de la plage demandée.
  async function join(parts, size, range, sliceBody) {
    const [, a, b] = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : [null, 0, size - 1];
    const start = +a,
      end = Math.min(+b, size - 1);
    let offset = 0;
    const selected = [];
    for (const part of parts) {
      const first = Math.max(0, start - offset),
        last = Math.min(part.size - 1, end - offset);
      if (first <= last) selected.push({ ...part, first, last });
      offset += part.size;
    }
    const actions = await batchMany("download", selected);
    let i = 0,
      reader,
      remaining;
    const body = new ReadableStream({
      async pull(controller) {
        for (;;) {
          if (!reader) {
            if (i === selected.length) return controller.close();
            check();
            const { first, last, size: length } = selected[i];
            const sub = first === 0 && last === length - 1 ? undefined : "bytes=" + first + "-" + last;
            const result = await action("GET", actions[i++].download, undefined, sub);
            if (
              result.status === 206 &&
              result.headers.get("Content-Range") !== "bytes " + first + "-" + last + "/" + length
            ) {
              await result.body?.cancel();
              throw Error("Plage Git LFS incorrecte.");
            }
            reader = sliceBody(result, length, sub).body.getReader();
            remaining = last - first + 1;
          }
          const { done, value } = await reader.read();
          if (done) {
            if (remaining !== 0) throw Error("Partie Git LFS incomplète.");
            reader = null;
            continue;
          }
          remaining -= value.byteLength;
          if (remaining < 0) throw Error("Partie Git LFS trop longue.");
          controller.enqueue(value);
          return;
        }
      },
      cancel() {
        return reader?.cancel();
      },
    });
    return new Response(
      body,
      range
        ? { status: 206, headers: { "Content-Range": "bytes " + start + "-" + end + "/" + size } }
        : {},
    );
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
        // Un refus précoce peut fermer le flux avant que le lecteur ne finisse.
        // Conserver le statut HTTP du serveur dans ce cas.
        const [sent, pumped] = await Promise.allSettled([
          action("PUT", actions.upload, stream.readable),
          pump(),
        ]);
        if (sent.status === "rejected") throw sent.reason;
        if (pumped.status === "rejected") throw pumped.reason;
        const result = sent.value;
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
  return { upload, download, verify, join };
}

// Chaque volume possède un pointeur Git LFS standard. Le commentaire de
// l’index décrit leur ordre pour afficher et restituer un seul fichier.
export function physical(file) {
  return file.parts
    ? file.parts.map((part, i) => ({ ...part, path: file.path + "." + String(i + 1).padStart(3, "0") }))
    : [file];
}

export function attributes(files) {
  let text = "# Échange IA · Git LFS\n";
  for (const file of files) {
    const { path, oid, size, parts } = file;
    if (!oid && !parts) continue;
    text += "# " + JSON.stringify([path, parts ? parts.map((p) => [p.oid, p.size]) : oid, size]) + "\n";
    for (const entry of physical(file)) {
      const pattern = "/" + entry.path.replace(/[*?[\]]/g, (c) => "\\" + c);
      text += JSON.stringify(pattern) + " filter=lfs diff=lfs merge=lfs -text\n";
    }
  }
  return text;
}

async function restorePointer(files, path, oid, size) {
  const file = files.get(path);
  if (
    !file ||
    file.oid ||
    file.parts ||
    typeof oid !== "string" ||
    !/^[a-f0-9]{64}$/.test(oid) ||
    !Number.isSafeInteger(size) ||
    size < 0
  )
    fail("Index LFS invalide.");
  const data = pointer({ oid, size });
  if (
    file.sha !==
    hex(await crypto.subtle.digest("SHA-1", enc.encode("blob " + data.length + "\0" + data)))
  )
    fail("Pointeur LFS incohérent.");
  return Object.assign(file, { oid, size });
}

export async function restoreAttributes(files, text) {
  for (const line of text.split("\n")) {
    if (!line.startsWith("# [")) continue;
    const [path, oid, size] = JSON.parse(line.slice(2));
    if (!Array.isArray(oid)) {
      await restorePointer(files, path, oid, size);
      continue;
    }
    if (
      typeof path !== "string" ||
      !path ||
      files.has(path) ||
      oid.length < 2 ||
      oid.length > 512 ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 2_000_000_000
    )
      fail("Index des volumes Git LFS invalide.");
    const file = { path, size, parts: oid.map(([oid, size]) => ({ oid, size })) };
    if (file.parts.some((p) => !(p.size > 0)) || file.parts.reduce((n, p) => n + p.size, 0) !== size)
      fail("Taille des volumes Git LFS invalide.");
    for (const [i, part] of physical(file).entries()) {
      const pointer = await restorePointer(files, part.path, part.oid, part.size);
      file.parts[i].sha = pointer.sha;
      files.delete(part.path);
    }
    files.set(path, file);
  }
  if (attributes([...files.values()].filter((f) => f.oid || f.parts).sort(comparePaths)) !== text)
    fail("Attributs Git LFS modifiés hors du Worker.");
}
export const comparePaths = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
