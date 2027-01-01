import { estimateMove } from "../src/move.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, generateKeyPairSync } from "node:crypto";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";

const origin = "https://salon.test";
const username = "admin";
const password = randomBytes(24).toString("hex");
const encryptionKey = randomBytes(32).toString("hex");
const options = (bindings, outboundService) =>
  convertV4MiniflareOptions({
    modules: true,
    scriptPath: ".cloudflare/output/v1/workers/default/bundle/index.js",
    compatibilityDate: "2026-12-17", // version de workerd fournie par Miniflare
    durableObjects: { SALON: { className: "Salon", useSQLite: true } },
    bindings: { TOKEN_ENCRYPTION_KEY: encryptionKey, ...bindings },
    outboundService,
  });
let mf = new Miniflare(options({ ADMIN_USERNAME: username, ADMIN_PASSWORD: password }));
after(() => mf.dispose());

function call(path, { method = "GET", token, cookie, data, body, headers } = {}) {
  return mf.dispatchFetch(origin + path, {
    method,
    headers: {
      ...(token && { Authorization: "Bearer " + token }),
      ...(cookie && { Cookie: cookie }),
      ...(data && { "Content-Type": "application/json" }),
      Origin: origin,
      "X-Salon": "dashboard",
      ...headers,
    },
    body: data ? JSON.stringify(data) : body,
  });
}
async function status(promise, expected) {
  const res = await promise;
  if (res.status !== expected)
    assert.fail("HTTP " + res.status + " au lieu de " + expected + " : " + (await res.text()));
  return res;
}
async function login() {
  const res = await status(call("/admin/login", { method: "POST", data: { username, password } }), 200);
  const cookie = res.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  return cookie.split(";")[0];
}
const hash = (data) => createHash("sha1").update(data).digest("hex");
const blobId = (bytes) => hash(Buffer.concat([Buffer.from("blob " + bytes.length + "\0"), bytes]));
const repo = "test/projects";
const bindings = {
  ADMIN_USERNAME: username,
  ADMIN_PASSWORD: password,
  GITHUB_REPOSITORY: repo,
  GITHUB_TOKEN: "github-fake",
  B2_ID_GIT: "fake",
  B2_KEY_GIT: "fake",
};

function services(name = repo) {
  const refs = new Map(),
    trees = new Map(),
    commits = new Map(),
    blobs = new Map(),
    lfs = new Map();
  const versions = [],
    deletes = [],
    unexpected = [];
  const flags = { hosts: [] }, classC = [];
  function version(fileName, body) {
    const fileId = String(versions.length + 1),
      data = Buffer.from(body ?? "");
    versions.push({
      fileId,
      fileName,
      data,
      action: body === null ? "hide" : "upload",
      uploadTimestamp: 1700000000000,
      contentLength: data.length,
      contentSha1: hash(data),
    });
  }
  async function mock(request) {
    const url = new URL(request.url),
      path = url.pathname,
      method = request.method;
    flags.hosts.push(url.hostname);
    if (/\/b2_(authorize_account|list_.*|copy_.*)$/.test(path)) classC.push(path.split("/").pop());
    const reply = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (path.endsWith("/b2_authorize_account"))
      return reply({
        accountId: "testaccount",
        authorizationToken: "temporary",
        apiInfo: {
          storageApi: {
            downloadUrl: "https://f001.backblazeb2.com",
            apiUrl: "https://api001.backblazeb2.com",
            allowed: {
              buckets: [{ name: "bucket-demo", id: "only" }],
              capabilities: [
                "listBuckets",
                "readFiles",
                "listFiles",
                "writeFiles",
                ...(flags.noDelete ? [] : ["deleteFiles"]),
              ],
            },
          },
        },
      });
    if (path.endsWith("/b2_list_buckets"))
      return reply({ buckets: [{ bucketId: "only", bucketType: "allPrivate" }] });
    if (path.endsWith("/b2_get_upload_url"))
      return reply({uploadUrl:"https://pod-1.backblaze.com/upload", authorizationToken:"up"});
    if (path === "/upload") {
      const fileName = decodeURIComponent(request.headers.get("X-Bz-File-Name"));
      const raw = Buffer.from(await request.arrayBuffer());
      const trailer = request.headers.get("X-Bz-Content-Sha1") === "hex_digits_at_end";
      version(fileName,trailer ? raw.subarray(0,-40) : raw);
      const {data,...info} = versions.at(-1);
      return reply(info);
    }
    if (path.endsWith("/b2_hide_file")) {
      const { fileName } = await request.json();
      const f = versions.find(v=>v.fileName===fileName);
      f.action = "hide";
      return reply({fileName,action:"hide"});
    }
    if (method === "GET" && path.startsWith("/file/bucket-demo/")) {
      const f=versions.find(v=>v.action!=="hide" && v.fileName===decodeURIComponent(path.slice("/file/bucket-demo/".length)));
      return f ? new Response(f.data) : reply({},404);
    }
    if (method === "HEAD" && path.startsWith("/file/bucket-demo/")) {
      const file = versions.find(f => f.action!=="hide" && f.fileName === decodeURIComponent(path.slice("/file/bucket-demo/".length)));
      return file ? new Response(null, { headers: {
        "X-Bz-File-Name": encodeURIComponent(file.fileName), "X-Bz-File-Id": file.fileId,
        "X-Bz-Upload-Timestamp":String(file.uploadTimestamp),"X-Bz-Content-Sha1": file.contentSha1, "Content-Length": String(file.contentLength),
      } }) : new Response(null, { status: 404 });
    }
    if (path.endsWith("/b2_list_file_names")) {
      const { prefix } = await request.json();
      return reply({
        files: versions.filter((v) => v.action!=="hide" && v.fileName.startsWith(prefix)).map(({ data, ...v }) => v),
      });
    }
    if (path.endsWith("/b2_list_file_versions")) {
      const { prefix, startFileId, maxFileCount } = await request.json();
      if (flags.cap) return reply({}, 403);
      if (flags.beforeList) await flags.beforeList();
      const list = versions.filter((v) => v.fileName.startsWith(prefix));
      let i = startFileId ? list.findIndex((v) => v.fileId === startFileId) : 0;
      if (i < 0) i = list.length;
      const end = i + Math.min(maxFileCount, flags.pageSize ?? 2),
        next = list[end];
      return reply({
        files: list.slice(i, end).map(({ data, ...v }) => v),
        nextFileName: next?.fileName ?? null,
        nextFileId: next?.fileId ?? null,
      });
    }
    if (path.endsWith("/b2_download_file_by_id")) {
      const fileId = url.searchParams.get("fileId");
      await flags.onCopy?.(fileId);
      return new Response(versions.find((v) => v.fileId === fileId).data, {
        headers: { "X-Bz-File-Id": fileId },
      });
    }
    if (path.endsWith("/b2_delete_file_version")) {
      if (flags.blockDelete) return reply({}, 503);
      const { fileId, fileName } = await request.json();
      const i = versions.findIndex((v) => v.fileId === fileId && v.fileName === fileName);
      if (i < 0) return reply({code:"file_not_present"}, 400);
      if (!fileName.startsWith("ancien/") && !fileName.startsWith("extrait/"))
        return reply({}, 403);
      versions.splice(i, 1);
      deletes.push(fileId);
      if (flags.lostDelete) return reply({}, 503);
      return reply({ fileId, fileName });
    }
    if (url.hostname === "github.com" && path === "/" + name + ".git/info/lfs/objects/batch") {
      if (
        request.headers.get("Authorization") !==
        "Basic " + Buffer.from("x-access-token:" + (flags.token || "github-fake")).toString("base64")
      )
        return reply({}, 401);
      const { objects, operation } = await request.json();
      return reply({
        objects: objects.map((file) => ({
          ...file,
          actions: { [operation]: { href: "https://media.githubusercontent.com/" + file.oid } },
        })),
      });
    }
    if (url.hostname === "media.githubusercontent.com") {
      if (request.headers.has("Authorization")) return reply({}, 403);
      if (method === "PUT") {
        if(flags.early){
          flags.early=false;
          return reply({},413);
        }
        const bytes = Buffer.from(await request.arrayBuffer());
        flags.putSizes?.push(bytes.length);
        if (bytes.length > flags.limit) return reply({}, 413);
        if (createHash("sha256").update(bytes).digest("hex") !== path.slice(1)) return reply({}, 400);
        lfs.set(path, bytes);
        return new Response("");
      }
      return new Response(flags.corruptLfs ? "corrompu" : lfs.get(path));
    }
    if (url.hostname === "api.github.com" && path.startsWith("/repos/" + name)) {
      if (request.headers.get("Authorization") !== "Bearer " + (flags.token || "github-fake"))
        return reply({}, 401);
      const route = path.slice(("/repos/" + name).length),
        key = route.split("/").at(-1);
      const data = method === "GET" ? null : await request.json();
      if (route === flags.missingRoute) return reply({}, 404);
      if (!route) return reply({ private: !flags.public, default_branch: "main", full_name: name });
      if (route === "/commits") return reply([{commit:{committer:{date:"2026-07-14T12:00:00Z"}}}]);
      if (route === "/git/ref/heads/main")
        return reply({ ref: "refs/heads/main", object: { type: "commit", sha: hash("main") } });
      if (route.startsWith("/git/ref/heads/")) {
        await flags.beforeHead?.();
        if (refs.has(key) && flags.staleReads > 0) {
          flags.staleReads--;
          return reply({}, 404);
        }
      }
      if (route.startsWith("/git/ref/heads/"))
        return refs.has(key)
          ? reply({ ref: "refs/heads/" + key, object: { type: "commit", sha: refs.get(key) } })
          : reply({}, 404);
      if (route === "/git/refs" || route.startsWith("/git/refs/heads/")) {
        const name = data.ref?.slice(11) ?? key;
        if (!name.startsWith("projet-") || (method === "POST" ? refs.has(name) : data.force !== false))
          return reply({}, 422);
        refs.set(name, data.sha);
        if (method === "POST" && !flags.omitReceipt)
          return reply({ ref: data.ref, object: { type: "commit", sha: data.sha } }, 201);
        return reply({});
      }
      if (route === "/git/blobs") {
        const bytes = Buffer.from(data.content, data.encoding),
          sha = blobId(bytes);
        blobs.set(sha, bytes);
        return reply({ sha });
      }
      if (route.startsWith("/git/blobs/")) {
        await flags.onVerify?.(key);
        return new Response(flags.corrupt === key ? "erreur" : blobs.get(key));
      }
      if (route === "/git/trees") {
        if (!data.tree.length) return reply({}, 404);
        const list = new Map(trees.get(data.base_tree)?.map((f) => [f.path, f]));
        for (const f of data.tree)
          if (f.sha === null) list.delete(f.path);
          else list.set(f.path, { ...f, size: blobs.get(f.sha).length });
        const tree = [...list.values()],
          sha = hash(JSON.stringify(tree));
        trees.set(sha, tree);
        return reply({ sha });
      }
      if (route.startsWith("/git/trees/"))
        return reply({ sha: key, tree: trees.get(key), truncated: false });
      if (route === "/git/commits") {
        const sha = hash(JSON.stringify(data));
        commits.set(sha, {
          sha,
          tree: { sha: data.tree },
          parents: data.parents.map((sha) => ({ sha })),
        });
        return reply({ sha });
      }
      if (route.startsWith("/git/commits/")) return reply(commits.get(key));
    }
    unexpected.push(method + " " + path);
    return reply({}, 500);
  }
  return { mock, classC, version, versions, deletes, refs, trees, commits, blobs, lfs, flags, unexpected };
}
async function setup(t) {
  const fake = services();
  t.after(() => assert.deepEqual(fake.unexpected, []));
  await mf.setOptions(options(bindings, fake.mock));
  const cookie = await login();
  const admin = (path, data) => call("/admin/" + path, { cookie, method: data ? "POST" : "GET", data });
  const create = (folder, storage = { storage: "github" }) =>
    admin("projects", { folder, title: "Test", objective: "Essai", mode: "auto", ...storage });
  const key = async (id, role = "A") =>
    (await (await status(admin("tokens/" + role + "?project=" + id, {}), 201)).json()).token;
  return { ...fake, admin, create, key, cookie };
}
test("GitHub privé, stockage cloisonné, envoi, lecture et aperçu", async (t) => {
  const { create, key, admin, cookie, flags, refs } = await setup(t);
  flags.public = true;
  await status(create("alpha"), 409);
  flags.public = false;
  await status(admin("storage/test", { folder: "alpha", storage: "github" }), 200);
  assert.equal(refs.size, 0);
  const { id } = await (await status(create("alpha"), 201)).json();
  const token = await key(id);
  const init = await (
    await status(call("/api/start?role=A&project=" + id, { token, method: "POST" }), 200)
  ).json();
  assert.equal(init.project.storage, "github");
  assert.doesNotMatch(JSON.stringify(init), /github-fake/);
  const upload = (path, body) =>
    call("/api/storage?path=" + encodeURIComponent(path), {
      token,
      method: "POST",
      body,
      headers: { "X-Content-Sha1": hash(body) },
    });
  await status(upload(".github/workflows/test.yml", "abc"), 400);
  await status(upload(".gitattributes", "abc"), 400);
  await status(call("/api/bucket?path=autre/secret", { token }), 403);
  await status(call("/api/storage", { token: await key(id, "B") }), 403);
  await status(upload("média/test.mp3", "abc"), 201);
  const body = "ID3" + "x".repeat(90) + "fin";
  await status(upload("média/test.mp3", body), 201);
  const path = encodeURIComponent("média/test.mp3");
  assert.equal(await (await status(call("/api/storage?path=" + path, { token }), 200)).text(), body);
  const listing = await (await status(admin("storage?project=" + id + "&dir="), 200)).json();
  assert.deepEqual(listing.items, [{ path: "média", folder: true }]);
  const partial = await status(
    call("/admin/storage?preview=1&project=" + id + "&path=" + path, {
      cookie,
      headers: { Range: "bytes=-3" },
    }),
    206,
  );
  assert.equal(await partial.text(), "fin");
  await Promise.all(["x.txt", "y.txt"].map((name) => status(upload(name, name), 201)));
  const files = (await (await status(call("/api/storage", { token }), 200)).json()).items;
  assert.deepEqual(
    files.map((f) => f.path),
    ["média/test.mp3", "x.txt", "y.txt"],
  );
  assert.deepEqual([...refs.keys()], ["projet-alpha"]);
});
test("Déplacement GitHub avec LFS, versions et reprises sans suppression anticipée", async (t) => {
  const { admin, create, key, refs, flags, version, versions, deletes, lfs, trees, commits, blobs } =
    await setup(t);
  const big = Buffer.alloc(10 * 1024 * 1024 + 1, 17);
  version("ancien/a", "nouveau");
  version("ancien/a", "ancien");
  version("ancien/masqué", null);
  version("ancien/masqué", "caché");
  version("ancien/son [2].wav", big);
  version("ancien-bis/autre", "intouchable");
  const { id } = await (
    await status(create("ancien", { bucket: "bucket-demo", alias: "GIT" }), 201)
  ).json();
  const token = await key(id);
  const move = (action = "next") =>
    admin("storage/move?project=" + id, { action, folder: "ancien", repo });
  await status(
    call("/admin/storage/move?project=" + id, { method: "POST", token, data: { action: "start" } }),
    401,
  );
  flags.noDelete = true;
  await status(move("start"), 409);
  flags.noDelete = false;
  let state = await (await status(move("start"), 202)).json();
  const until = async (phase) => {
    for (let i = 0; i < 32 && state.phase !== phase; i++)
      state = await (await status(move(), 202)).json();
    assert.equal(state.phase, phase);
  };
  await status(call("/api/storage?path=autre", { method: "POST", body: "x", token }), 409);
  await until("transfer");
  flags.corruptLfs = true;
  flags.corrupt = blobId(Buffer.from("nouveau"));
  await status(move(), 502);
  flags.corrupt = null;
  await status(move(), 409);
  assert.equal(lfs.size, 1);
  assert.equal(refs.size, 0);
  assert.deepEqual(deletes, []);
  flags.corruptLfs = false;
  await until("compare");
  versions[0].fileId = "different";
  await status(move(), 409);
  versions[0].fileId = "1";
  assert.deepEqual(deletes, []);
  assert.equal(refs.size, 0);
  await until("clean");
  const head = refs.get("projet-ancien"),
    commit = commits.get(head);
  const latest = trees.get(commit.tree.sha);
  assert.deepEqual(
    latest.map((f) => f.path),
    ["a", "son [2].wav", ".gitattributes"],
  );
  assert.match(
    blobs.get(latest[1].sha).toString(),
    /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:/,
  );
  assert.deepEqual(
    trees.get(commits.get(commit.parents[0].sha).tree.sha).map((f) => f.path),
    ["versions/1/a", "versions/3/masqué"],
  );
  refs.set("projet-ancien", hash("different"));
  await status(move(), 409);
  refs.set("projet-ancien", head);
  flags.blockDelete = true;
  await status(move(), 502);
  flags.blockDelete = false;
  assert.equal(deletes.length, 0);
  assert.equal((await (await status(move(), 202)).json()).cleaned, 5);
  await status(move(), 200);
  const log = await (await status(call("/api/events?after=0", { token }), 200)).json();
  assert.ok(
    log.items.some((item) => item.notice === "folder" && item.text.includes("dossier B2 est vide")),
  );
  assert.deepEqual(deletes, ["5", "4", "3", "2", "1"]);
  assert.deepEqual(
    versions.map((f) => f.fileName),
    ["ancien-bis/autre"],
  );
  const file = await status(call("/api/storage?path=son%20%5B2%5D.wav", { token }), 200);
  assert.ok(big.equals(Buffer.from(await file.arrayBuffer())));
  assert.equal((await (await call("/api/project", { token })).json()).storage, "github");
});
test("Envoi direct LFS, lien dans le fil, copie sélective et retour à un petit fichier", async (t) => {
  const { create, key, admin, refs, lfs, trees, commits } = await setup(t);
  const { id } = await (await status(create("sources"), 201)).json();
  const token = await key(id);
  const file = Buffer.alloc(10 * 1024 * 1024, 23);
  const upload = (path, body) =>
    call("/api/storage?path=" + path, {
      token,
      method: "POST",
      body,
      headers: { "X-Content-Sha1": hash(body) },
    });
  await status(upload("plans/a.mp4", file), 201);
  await status(upload("b.txt", "B"), 201);
  assert.equal(lfs.size, 1);
  const guide = await (await status(call("/api/guide?topic=storage", { token }), 200)).json();
  assert.match(guide.guide, /Git LFS/);
  await status(
    call("/api/messages", { token, method: "POST", data: { text: "[Plan](b2:plans/a.mp4)" } }),
    201,
  );
  const draft = {
    folder: "copie",
    title: "Copie",
    mode: "auto",
    objective: "Réutiliser le plan",
    storage: "github",
    history: { through: null, files: [], bucketFiles: ["plans/a.mp4"] },
  };
  const { ticket } = await (await status(admin("projects?project=" + id, draft), 202)).json();
  assert.ok(!refs.has("projet-copie"));
  const copy = await (await status(admin("projects/import?project=" + id, { ticket }), 201)).json();
  const second = await key(copy.id);
  const items = await (await status(call("/api/storage", { token: second }), 200)).json();
  assert.deepEqual(
    items.items.map((i) => i.path),
    ["plans/a.mp4"],
  );
  await status(upload("plans/a.mp4", "court"), 201);
  assert.ok(
    !trees
      .get(commits.get(refs.get("projet-sources")).tree.sha)
      .some((f) => f.path === ".gitattributes"),
  );
  const read = (key) => status(call("/api/storage?path=plans/a.mp4", { token: key }), 200);
  assert.equal(await (await read(token)).text(), "court");
  assert.ok(file.equals(Buffer.from(await (await read(second)).arrayBuffer())));
});
test("Copie B2 vers GitHub sans publication partielle, annulation et conservation des versions inattendues", async (t) => {
  const { admin, create, refs, version, deletes, versions } = await setup(t);
  version("extrait/a", "version 1");
  const { id } = await (
    await status(create("extrait", { bucket: "bucket-demo", alias: "GIT" }), 201)
  ).json();
  const draft = {
    folder: "nouveau",
    title: "Extrait",
    mode: "auto",
    objective: "Copie",
    storage: "github",
    history: { through: null, files: [], bucketFiles: ["a", "b"] },
  };
  const copy = async () =>
    (await (await status(admin("projects?project=" + id, draft), 202)).json()).ticket;
  const step = (ticket) => admin("projects/import?project=" + id, { ticket });
  const ticket = await copy();
  await status(step(ticket), 202);
  await status(step(ticket), 404);
  assert.equal(refs.size, 0);
  version("extrait/b", "version 2");
  const next = await copy();
  await status(step(next), 202);
  await status(step(next), 201);
  assert.ok(refs.has("projet-nouveau"));
  const move = (action = "next") =>
    admin("storage/move?project=" + id, { action, folder: "extrait", repo });
  await status(move("start"), 202);
  await status(move("cancel"), 200);
  assert.deepEqual(deletes, []);
  let result = await (await status(move("start"), 202)).json();
  for (let i = 0; i < 20 && result.phase !== "clean"; i++)
    result = await (await status(move(), 202)).json();
  assert.equal(result.phase, "clean");
  version("extrait/z", "externe");
  assert.equal((await (await status(move(), 202)).json()).cleaned, 2);
  await status(move(), 409);
  await status(move("cancel"), 409);
  await status(move("keep"), 200);
  assert.deepEqual(
    versions.map((v) => v.fileName),
    ["extrait/z"],
  );
});

test("Réglages GitHub administrateur, rotation, persistance et conservation des destinations", async () => {
  const secondRepo = "test/archives";
  const first = services(),
    second = services(secondRepo);
  const local = {
    ADMIN_USERNAME: username,
    ADMIN_PASSWORD: password,
    B2_ID_GIT: "fake",
    B2_KEY_GIT: "fake",
  };
  const mock = (request) =>
    new URL(request.url).pathname.startsWith("/repos/" + secondRepo)
      ? second.mock(request)
      : first.mock(request);
  await mf.setOptions(options(local, mock));
  const cookie = await login();
  const configure = (data, headers) =>
    call("/admin/github", { cookie, method: data ? "POST" : "GET", data, headers });
  const get = async () => (await status(configure(), 200)).json();
  const initial = await get();
  assert.deepEqual(initial, { repo: null, repositories: [], revision: 0 });
  const dashboard = await (await status(call("/admin/events", { cookie }), 200)).json();
  assert.deepEqual(dashboard.github, initial);
  const secret = "private-web-value",
    rotated = "private-new-value";
  first.flags.token = secret;
  const data = { repo, token: secret, revision: 0, action: "save" };
  await status(call("/admin/github"), 401);
  await status(call("/admin/github", { method: "POST", data }), 401);
  await status(configure(data, { Origin: "https://elsewhere.test" }), 403);
  await status(configure({ ...data, repo: "test/../autre" }), 400);
  await status(configure({ ...data, token: "" }), 409);
  await status(configure({ ...data, action: "test" }), 200);
  assert.deepEqual(await get(), initial);
  first.flags.public = true;
  await status(configure(data), 409);
  first.flags.public = false;
  await status(configure({ ...data, token: "wrong" }), 409);
  assert.deepEqual(await get(), initial);
  const saved = await (await status(configure(data), 200)).json();
  assert.deepEqual(saved, { repo, repositories: [repo], revision: 1 });
  assert.equal(first.refs.size, 0);
  await status(configure(data), 409);
  const create = (folder, githubRepo) =>
    call("/admin/projects", {
      method: "POST",
      cookie,
      data: {
        storage: "github",
        githubRepo,
        folder,
        title: "Test",
        objective: "Essai",
        mode: "step",
      },
    });
  const { id } = await (await status(create("depuis-web", repo), 201)).json();
  const adminFile = () => call("/admin/storage?project=" + id, { cookie });
  const agent = (
    await (await status(call("/admin/tokens/A?project=" + id, { method: "POST", cookie }), 201)).json()
  ).token;
  await status(call("/admin/github", { token: agent }), 401);
  await status(call("/admin/github", { token: agent, method: "POST", data }), 401);
  const agentData = await (
    await status(call("/api/start?role=A&project=" + id, { token: agent, method: "POST" }), 200)
  ).text();
  assert.doesNotMatch(agentData, /private-web-value|test\/projects|githubDefault/);
  first.flags.token = rotated;
  await status(adminFile(), 409);
  await status(configure({ ...data, token: rotated, revision: 1 }), 200);
  await status(configure({ ...data, token: "", revision: 2 }), 200);
  await status(adminFile(), 200);
  await status(configure({ ...data, repo: secondRepo, token: "", revision: 3 }), 409);
  const source = await (
    await status(
      call("/admin/projects", {
        cookie,
        method: "POST",
        data: {
          folder: "pendant",
          title: "Déplacement",
          mode: "auto",
          objective: "Essai",
          bucket: "bucket-demo",
          alias: "GIT",
        },
      }),
      201,
    )
  ).json();
  const move = (action) =>
    call("/admin/storage/move?project=" + source.id, {
      cookie,
      method: "POST",
      data: { action, folder: "pendant", repo },
    });
  await status(move("start"), 202);
  second.flags.token = "alternate-token";
  await status(configure({ ...data, repo: secondRepo, token: second.flags.token, revision: 3 }), 200);
  assert.deepEqual(await get(), { repo: secondRepo, repositories: [secondRepo, repo], revision: 4 });
  const active = await (
    await status(call("/admin/events?project=" + source.id, { cookie }), 200)
  ).json();
  assert.equal(active.project.githubRepo, repo);
  assert.equal(active.project.githubDefault, secondRepo);
  let progress;
  for (let i = 0; i < 12; i++) {
    const step = await move("next");
    progress = await step.json();
    if (step.status === 200) break;
    assert.equal(step.status, 202);
  }
  assert.equal(progress.phase, "done");
  assert.ok(first.refs.has("projet-pendant"));
  assert.ok(!second.refs.has("projet-pendant"));
  await status(create("stale", repo), 409);
  await status(create("destination", secondRepo), 201);
  assert.ok(second.refs.has("projet-destination"));
  assert.ok(!first.refs.has("projet-destination"));
  const events = await (await status(call("/admin/events?project=" + id, { cookie }), 200)).json();
  assert.equal(events.project.githubRepo, repo);
  assert.equal(events.project.githubDefault, secondRepo);
  assert.deepEqual(events.github, await get());
  assert.doesNotMatch(JSON.stringify(events), /private-new-value|private-web-value|alternate-token/);
  await status(adminFile(), 200);
  await status(
    call("/api/storage?path=media.mp4", {
      token: agent,
      method: "POST",
      body: Buffer.alloc(10 * 1024 * 1024, 12),
    }),
    201,
  );
  assert.equal(first.lfs.size, 1);
  assert.equal(second.lfs.size, 0);
  // Une mauvaise clé doit rendre le jeton illisible, même après redémarrage du Worker.
  await mf.setOptions(options({ ...local, TOKEN_ENCRYPTION_KEY: "f".repeat(64) }, mock));
  await status(adminFile(), 503);
  await mf.setOptions(options(local, mock));
  await status(adminFile(), 200);
  assert.deepEqual([...first.unexpected, ...second.unexpected], []);
});

test("Estimation · débit mesuré, taille, parallélisme et nettoyage restant", () => {
  const timings = { list: { ms: 1000, count: 1 }, setup: { ms: 500, count: 1 } };
  const MiB = 1048576;
  const lfs = { n: 5, bytes: 100 * MiB, copied: 2, verified: 2, copyBytes: 40 * MiB, verifyBytes: 40 * MiB };
  const state = { phase: "transfer", total: 5, done: 2, groups: { lfs }, timings };
  assert.equal(estimateMove({ ...state, phase: "list" }), null);
  assert.equal(estimateMove(state), null);
  Object.assign(lfs, { copyRate: 1200, verifyRate: 800 });
  const slow = estimateMove(state);
  state.overlap = 0.6;
  const fast = estimateMove(state);
  assert.ok(fast < slow);
  lfs.bytes += 120 * MiB;
  assert.ok(estimateMove(state) > slow);
  lfs.verifyRate = 4000;
  assert.ok(estimateMove(state) > slow * 2);
  timings.delete = { ms: 6000, count: 2 };
  state.phase = "clean";
  assert.equal(estimateMove(state) - estimateMove({ ...state, done: 3 }), 3);
  assert.equal(estimateMove({ ...state, phase: "done" }), 0);
});

// setOptions conserve le SQLite des tests précédents, y compris les dépôts enregistrés.
async function isolated(t) {
  const previous = mf;
  mf = new Miniflare(options(bindings));
  t.after(async () => {
    await mf.dispose();
    mf = previous;
  });
  return setup(t);
}

test("Branche absente · premier commit indépendant et lecture différée après création", async t => {
  const { admin, create, flags, refs, commits, trees } = await isolated(t);
  for (const storage of ["github", "both"]) {
    const folder = "vide-" + storage;
    const branch = "projet-" + folder;
    const config = storage === "github" ? { storage } : { storage, bucket: "bucket-demo", alias: "GIT" };
    await status(admin("storage/test", { ...config, folder }), 200);
    assert.ok(!refs.has(branch));
    flags.staleReads = 1;
    flags.omitReceipt = storage === "both";
    const { id } = await (await status(create(folder, config), 201)).json();
    assert.equal(flags.staleReads, flags.omitReceipt ? 0 : 1);
    const commit = commits.get(refs.get(branch));
    assert.deepEqual(commit.parents, []);
    assert.deepEqual(trees.get(commit.tree.sha).map(f => f.path), [".gitattributes"]);
    const list = await status(admin("storage/index?project=" + id + "&source=github"), 200);
    assert.deepEqual((await list.json()).items, []);
    assert.equal(flags.staleReads, 0);
    await status(admin("storage/test?project=" + id, { folder, existing: true, storage: "github" }), 200);
  }
  assert.deepEqual([...refs.keys()], ["projet-vide-github", "projet-vide-both"]);
});

test("Erreurs GitHub · distinguer dépôt, initialisation, écriture et branche déjà occupée", async t => {
  const { create, admin, flags, refs } = await isolated(t);
  flags.missingRoute = "";
  assert.match((await (await status(create("nouveau"), 404)).json()).error, /Dépôt.*test\/projects.*jeton/);
  flags.missingRoute = "/git/ref/heads/main";
  const config = await status(admin("github", { action: "test", repo }), 404);
  assert.match((await config.json()).error, /par défaut.*README/);
  flags.missingRoute = "/git/refs";
  const denied = await status(create("nouveau"), 404);
  assert.match((await denied.json()).error, /créer la branche.*projet-nouveau.*Contents/);
  assert.equal(refs.size, 0);
  flags.missingRoute = undefined;
  refs.set("projet-nouveau", hash("autre"));
  await status(create("nouveau"), 409);
  assert.equal(refs.get("projet-nouveau"), hash("autre"));
});

test("Branche liée supprimée · la vérification signale le nom sans la recréer", async t => {
  const { admin, create, refs } = await isolated(t);
  const { id } = await (await status(create("lie"), 201)).json();
  refs.delete("projet-lie");
  const check = await status(admin("storage/test?project=" + id, {
    existing: true, storage: "github", folder: "lie",
  }), 404);
  assert.match((await check.json()).error, /projet-lie.*restaurez/);
  assert.equal(refs.size, 0);
});

function temporaryKey() {
  return generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
}

test("SSH des IA · clé distincte, messages protégés, autorisation par projet et retrait", async t => {
  const { create, admin, key } = await isolated(t);
  const { id } = await (await status(create("atelier"), 201)).json();
  const other = (await (await status(create("atelier2"), 201)).json()).id;
  const a = await key(id), b = await key(id, "B"), c = await key(id, "C");
  const outsider = await key(other);
  const target = "?project=" + id;
  const agents = data => admin("github/agents" + target, { repo, folder: "atelier", confirm: true, revision: null, ...data });
  const ssh = token => call("/api/github/ssh", { method:"POST", token });
  const message = () => admin("messages" + target, { text: "@cerveau Travaille sur le projet" });
  await status(message(), 409);
  await status(agents({ action: "grant", deployKey: "ssh-ed25519 clé publique" }), 400);
  const secret = temporaryKey();
  await status(agents({ action: "grant", deployKey: secret, repo:"test/inconnu" }), 409);
  await status(agents({ action: "grant", deployKey: secret, confirm:false }), 400);
  const saved = await (await status(agents({ action: "grant", deployKey: secret }), 200)).json();
  assert.ok(saved.deployAuthorized);
  await status(message(), 201);
  await status(admin("messages" + target, { text: "Clé envoyée par erreur " + secret }), 400);
  await status(ssh(outsider), 409);
  await status(call("/api/github/ssh", { token:a }), 404);
  await status(call("/api/github/ssh?project=" + other, { method:"POST", token:a }), 403);
  for (const token of [a,b,c]) {
    const response = await status(ssh(token), 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const result = await response.json();
    assert.equal(result.remote, "git@github.com:" + repo + ".git");
    assert.equal(result.branch, "projet-atelier");
    assert.ok(result.privateKey === secret);
    for (const path of ["events","github","project","start"]) {
      const r = await status(call("/api/" + path, { token, method:path === "start" ? "POST":"GET" }), 200);
      assert.doesNotMatch(await r.text(), /PRIVATE KEY|github-fake|privateKey":/);
    }
  }
  assert.doesNotMatch(await (await admin("events" + target)).text(), /PRIVATE KEY|github-fake/);
  await status(agents({ action:"withdraw", revision:saved.deployRevision }), 200);
  await status(ssh(a), 409);
  await status(message(), 409);
  await status(agents({ action:"grant", revision:saved.deployRevision }), 200);
  const remove = { action: "save", repo, revision: 0, removeDeploy: true };
  await status(admin("github", remove), 409);
  await status(admin("github", { ...remove, deployRevision: saved.deployRevision }), 200);
  await status(ssh(a),409);
});

async function eventually(condition) {
  for (let n = 0; n < 500; n++) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail("Échéance du déplacement dépassée");
}

test("Délégation GitHub · un ordre explicite, un agent, pause et poursuite sans nouvel ordre", async t => {
  const { admin, create, key, version, refs, deletes } = await isolated(t);
  version("ancien/film.txt", "Projet");
  version("autre/film.txt", "À préserver");
  const { id } = await (await status(create("ancien",{bucket:"bucket-demo",alias:"GIT"}),201)).json();
  const a = await key(id), b = await key(id,"B");
  const post = (token, event) => call("/api/github/move", { method:"POST",token,data:{event,repo:"test/intrus",action:"keep"} });
  await status(post(a,1),403);
  await status(call("/api/state",{method:"POST",token:a,data:{state:"running"}}),200);
  const secret = temporaryKey();
  const config = await (await status(admin("github", {action:"save",repo,revision:0,deployKey:secret}),200)).json();
  assert.ok(config.sshRevisions[repo.toLowerCase()]);
  const p = (await (await admin("events?project="+id)).json()).project;
  const delegate = (patch={}) => admin("github/agents?project="+id,{action:"request",folder:"ancien",agent:"A",repo,
    confirm:true, revision:p.deployRevision, deleteVerifiedSource:true,...patch});
  await status(delegate({deleteVerifiedSource:false}),400);
  const request = (await (await status(delegate(),200)).json()).githubRequest;
  await status(post(b,request.event),403);
  await status(post(a,request.event+1),403);
  await status(delegate({action:"withdraw"}),200);
  await status(post(a,request.event),403);
  const { event } = (await (await status(delegate(),200)).json()).githubRequest;
  await status(delegate(),409);
  let progress = await (await status(post(a,event),202)).json();
  assert.equal(progress.etaSeconds,null);
  assert.equal(progress.phase,"list");
  const control = action => admin("storage/move?project=" + id, { action, moveId: progress.moveId });
  await status(control("pause"), 200);
  const paused = (await (await call("/api/github", { token:a })).json()).progress;
  assert.equal(paused.paused, true);
  await status(post(a,event), 409);
  await status(call("/api/github/move", { method:"POST", token:a, data:{event, action:"resume"} }), 409);
  await status(control("resume"), 200);
  await status(call("/api/github/ssh",{token:a,method:"POST"}),409);
  assert.equal(progress.background, true);
  await eventually(async () => (await (await call("/api/github",{token:a})).json()).ssh);
  assert.ok(refs.has("projet-ancien"));
  assert.deepEqual(deletes,["1"]);
  await status(post(a,event),403);
  const statusData = await (await call("/api/github",{token:a})).json();
  assert.equal(statusData.request,null);
  assert.equal(statusData.ssh,true);
  await status(call("/api/github/ssh",{token:a,method:"POST"}),200);
  assert.equal((await (await call("/api/project",{token:a})).json()).state,"ready");
});

test("Génération SSH · accès admin, copie persistante, rotation explicite et clé utilisable", async t => {
  const { admin, create, key } = await isolated(t);
  const { id } = await (await status(create("generation"), 201)).json();
  const token = await key(id);
  const data = { action: "generate", repo, revision: 0 };
  const ssh = () => call("/api/github/ssh", { method: "POST", token });
  const generate = patch => admin("github", { ...data, ...patch });
  await status(call("/admin/github", { method: "POST", token, data }), 401);
  await status(generate({repo: "../invalide"}), 400);
  await status(generate({repo: "test/inconnu"}), 409);
  await status(generate({deployKey: "incompatible"}), 400);
  const response = await status(generate(), 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const saved = await response.json();
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE KEY|privateKey|github-fake|sealed/);
  const revision = saved.sshRevisions[repo], publicKey = saved.sshPublicKeys[repo];
  await status(call("/admin/github/ssh-test", { method:"POST", token, data:{ repo, revision } }), 401);
  await status(admin("github/ssh-test", { repo, revision:"old" }), 409);
  await status(admin("github/ssh-test", { repo:"a/b;echo", revision }), 400);
  assert.match(publicKey, /^ssh-ed25519 [A-Za-z0-9+/=]+ echange-ia$/);
  assert.deepEqual(await (await admin("github")).json(), saved);
  await status(ssh(), 409);
  await status(generate(), 409);
  await status(generate({ deployRevision: revision }), 409);
  await status(admin("github/agents?project=" + id, {
    repo, folder: "generation", action: "grant", revision, confirm: true,
  }), 200);
  const { privateKey } = await (await status(ssh(), 200)).json();
  assert.ok(privateKey.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----"));
  await verifyOpenSSH(t, privateKey, publicKey);
  const rotated = await (await status(generate({ deployRevision: revision, replace: true }), 200)).json();
  assert.notEqual(rotated.sshPublicKeys[repo], publicKey);
  await status(ssh(), 409);
  await status(generate({ deployRevision: revision, replace: true }), 409);
  const imported = await (await status(admin("github", {
    ...data, action: "save", deployRevision: rotated.sshRevisions[repo], deployKey: temporaryKey(),
  }), 200)).json();
  assert.equal(imported.sshPublicKeys, undefined);
});

async function verifyOpenSSH(t, privateKey, publicKey) {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "echange-ssh-"));
  try {
    const path = join(dir, "key");
    writeFileSync(path, privateKey, { mode: 0o600, flag: "wx" });
    const check = spawnSync("ssh-keygen", ["-y", "-P", "", "-f", path], { encoding: "utf8" });
    if (check.error?.code === "ENOENT") return t.diagnostic("Vérification OpenSSH ignorée, ssh-keygen absent");
    assert.equal(check.status, 0);
    assert.equal(check.stdout.trim().split(" ")[1], publicKey.split(" ")[1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Génération SSH à la configuration · vérification du nouveau dépôt avant enregistrement", async t => {
  const { admin } = await isolated(t);
  const target = "test/nouveau";
  const fake = services(target);
  await mf.setOptions(options(bindings, fake.mock));
  const setup = token => admin("github", { action: "generate", repo: target, revision: 0, token });
  await status(setup("incorrect"), 409);
  assert.equal((await (await admin("github")).json()).sshRevisions, undefined);
  const result = await (await status(setup("github-fake"), 200)).json();
  assert.equal(result.repo, target);
  assert.match(result.sshPublicKeys[target], /^ssh-ed25519 /);
  const second = await (await status(admin("github", {
    action: "generate", repo, revision: result.revision,
  }), 200)).json();
  assert.equal(second.repo, target);
  assert.equal(second.sshPublicKeys[target], result.sshPublicKeys[target]);
  assert.notEqual(second.sshPublicKeys[repo], second.sshPublicKeys[target]);
  assert.deepEqual(fake.unexpected, []);
});

test("Pause persistante · inventaire en vol et arrêt avant la suppression d’une version B2", async t => {
  const { admin, create, version, flags, deletes } = await isolated(t);
  version("ancien/film.txt", "Projet");
  const { id } = await (await status(create("ancien", {bucket:"bucket-demo",alias:"GIT"}),201)).json();
  const url = "storage/move?project=" + id;
  const start = () => admin(url, { action:"start", folder:"ancien", repo });
  const { moveId } = await (await status(start(),202)).json();
  const move = action => admin(url, { action, moveId });
  const info = async () => (await (await admin("events?project=" + id)).json()).project.move;
  const pauseDuring = async hook => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    flags[hook] = async () => { entered.resolve(); await release.promise; };
    const step = move("next");
    await entered.promise;
    try {
      const pause = await (await status(move("pause"),200)).json();
      assert.equal(pause.busy, true);
      assert.equal(pause.paused, true);
      await status(move("resume"),409);
    } finally {
      flags[hook] = null;
      release.resolve();
    }
    const result = await (await status(step,202)).json();
    assert.equal(result.paused, true);
    assert.equal((await info()).paused, true);
    await status(move("next"),409);
    await status(admin(url,{ action:"resume", moveId:"old" }),409);
    assert.deepEqual(deletes, []);
    return result;
  };
  const upload = await pauseDuring("beforeList");
  assert.equal(upload.phase, "transfer");
  assert.equal(upload.total, 1);
  assert.equal((await (await status(move("resume"),200)).json()).paused, false);
  let progress;
  for (let i=0; i<15 && progress?.phase!=="clean"; i++)
    progress = await (await status(move("next"),202)).json();
  assert.equal(progress.phase, "clean");
  assert.equal((await pauseDuring("beforeHead")).done, 0);
  await status(move("resume"),200);
  await status(move("next"),202);
  await status(move("next"),200);
  assert.deepEqual(deletes, ["1"]);
  assert.equal(await info(), null);
});

test("Deux copies et deux contrôles simultanés · pause, reprise et progression globale", {timeout: 30000}, async t => {
  const { admin, create, version, flags, deletes, refs } = await isolated(t);
  const count = 17;
  for (let i = 0; i < count; i++) version("ancien/f" + String(i).padStart(2, "0"), "data-" + i);
  const { id } = await (await status(create("ancien", {bucket:"bucket-demo",alias:"GIT"}),201)).json();
  const url = "storage/move?project=" + id;
  let state = await (await status(admin(url, { action:"start", folder:"ancien", repo }),202)).json();
  const move = action => admin(url, { action, moveId: state.moveId });
  const info = async () => (await (await admin("events?project=" + id)).json()).project.move;
  while (state.phase === "list") state = await (await status(move("next"),202)).json();
  assert.equal(state.percent, 0);
  const four = Promise.withResolvers(), release = Promise.withResolvers();
  let copying = 0, checking = 0, peakCopy = 0, peakCheck = 0;
  const reads = new Set(), checks = new Set();
  const wait = async () => {
    if (copying === 2 && checking === 2) four.resolve();
    await release.promise;
  };
  flags.onCopy = async file => {
    assert.ok(!reads.has(file));
    reads.add(file);
    peakCopy = Math.max(peakCopy, ++copying);
    if (+file > 2) await wait();
    copying--;
  };
  flags.onVerify = async key => {
    assert.ok(!checks.has(key));
    checks.add(key);
    peakCheck = Math.max(peakCheck, ++checking);
    await wait();
    checking--;
  };
  const step = move("next");
  let timer;
  try {
    await Promise.race([four.promise, new Promise((_,reject) => {
      timer = setTimeout(() => reject(Error("Quatre opérations simultanées attendues")), 6000);
    })]);
    const busy = await info();
    assert.equal(busy.copying, 2);
    assert.equal(busy.checking, 2);
    await status(move("pause"),200);
  } finally {
    clearTimeout(timer);
    release.resolve();
  }
  state = await (await status(step,202)).json();
  assert.equal(state.copied, 4);
  assert.equal(state.verified, 2);
  assert.ok(state.paused);
  assert.equal(refs.size, 0);
  await status(move("next"),409);
  await status(move("resume"),200);
  for (let i=0; i<35 && state.phase!=="done"; i++) {
    const next = await (await move("next")).json();
    assert.ok(next.percent >= state.percent);
    assert.ok(next.copied >= next.verified);
    if (next.phase !== "done") assert.ok(next.percent < 100);
    if (refs.size || deletes.length) assert.equal(next.verified, count);
    state = next;
  }
  assert.equal(state.percent, 100);
  assert.equal(state.etaSeconds, 0);
  assert.equal(peakCopy, 2);
  assert.equal(peakCheck, 2);
  assert.equal(reads.size, count);
  assert.equal(checks.size, count);
  assert.equal(deletes.length, count);
});

test("Reprise d’un déplacement existant · conserver les copies et les vérifications terminées", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { initializeTransfer, progress } = await import("../src/transfer.js");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE git_versions(project,seq,path,action,size,sha,checked DEFAULT 0);
      INSERT INTO git_versions VALUES(1,0,'a','upload',30,'sha1',0),(1,1,'b','upload',40,'sha2',0);`);
    const sql = { exec(query, ...values) { return db.prepare(query).all(...values); } };
    const upload = { phase: "upload", done: 2, total: 2, paused: true };
    initializeTransfer(sql, 1, upload);
    assert.equal(upload.phase, "transfer");
    assert.equal(progress(upload).copied, 2);
    assert.equal(progress(upload).verified, 0);
    assert.equal(progress(upload).paused, true);
    const verify = { phase: "verify", total: 2, done: 1, commit: "prior" };
    initializeTransfer(sql, 1, verify);
    assert.equal(progress(verify).verifyBytes, 30);
    assert.equal(progress(verify).verified, 1);
    assert.equal(verify.commit, "prior");
    const cleanup = { phase: "clean", total: 2, done: 1 };
    initializeTransfer(sql, 1, cleanup);
    assert.equal(progress(cleanup).verified, 2);
    assert.equal(progress(cleanup).cleaned, 1);
    assert.ok(progress(cleanup).percent > progress(verify).percent);
  } finally { db.close(); }
});

test("Déplacement autonome · pause pendant l’inventaire et reprise sans navigateur", { timeout: 20000 }, async t => {
  const { admin, create, version, flags, deletes, refs } = await isolated(t);
  version("ancien/film.txt", "Projet");
  version("autre/film.txt", "À préserver");
  const { id } = await (await status(create("ancien", {bucket:"bucket-demo",alias:"GIT"}),201)).json();
  const url = "storage/move?project=" + id;
  const info = async () => (await (await admin("events?project=" + id)).json()).project;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  flags.beforeList = async () => { entered.resolve(); await release.promise; };
  const { moveId, background } = await (await status(admin(url, {
    action:"start", folder:"ancien", repo, background:true,
  }),202)).json();
  assert.equal(background, true);
  const control = action => admin(url, { action, moveId, background:true });
  try {
    await entered.promise;
    const pause = await (await status(control("pause"),200)).json();
    assert.equal(pause.busy, true);
    assert.equal(pause.paused, true);
    await status(control("resume"),409);
  } finally {
    flags.beforeList = null;
    release.resolve();
  }
  await eventually(async () => !(await info()).move.busy);
  await new Promise(resolve => setTimeout(resolve, 350));
  const saved = (await info()).move;
  assert.equal(saved.phase, "transfer");
  assert.equal(saved.paused, true);
  assert.equal(saved.total, 1);
  assert.deepEqual(deletes, []);
  await status(control("resume"),200);
  // Aucune requête au Worker jusqu’à la suppression vérifiée de la source.
  await eventually(() => deletes.length === 1);
  await eventually(async () => !(await info()).move);
  assert.equal((await info()).storage, "github");
  assert.ok(refs.has("projet-ancien"));
  assert.deepEqual(deletes, ["1"]);
});

test("Budget B2 · 100 versions déplacées, vérifiées et nettoyées sans liste par fichier", async t => {
  const { admin, create, version, flags, deletes, classC } = await isolated(t);
  flags.pageSize = 1000;
  for (let i=0; i<100; i++) version("ancien/f" + String(i).padStart(3,"0"), "data-" + i);
  const { id } = await (await status(create("ancien", {bucket:"bucket-demo",alias:"GIT"}),201)).json();
  classC.length = 0;
  const url = "storage/move?project=" + id;
  await status(admin(url, { action:"start", folder:"ancien", repo, background:true }),202);
  await eventually(() => deletes.length === 100);
  await eventually(async () => !(await (await admin("events?project=" + id)).json()).project.move);
  assert.equal(deletes.length, 100);
  assert.deepEqual(classC, ["b2_authorize_account", "b2_list_buckets",
    "b2_list_file_versions", "b2_list_file_versions", "b2_list_file_versions"]);
  const project = (await (await admin("events?project=" + id)).json()).project;
  assert.equal(project.lastMove.percent, 100);
  assert.equal(project.lastMove.cleaned, 100);
});

test("Plafond B2 · arrêt immédiat, suivi sans appel B2 et reprise explicite", async t => {
  const { admin, create, version, flags, deletes, classC } = await isolated(t);
  version("ancien/fiche.txt", "Projet");
  const { id } = await (await status(create("ancien", {bucket:"bucket-demo",alias:"GIT"}),201)).json();
  const url = "storage/move?project=" + id;
  const info = async () => (await (await admin("events?project=" + id)).json()).project;
  flags.cap = true;
  const { moveId } = await (await status(admin(url, {
    action:"start", folder:"ancien", repo, background:true,
  }),202)).json();
  await eventually(async () => (await info()).move?.paused);
  const count = classC.length;
  for (let i=0; i<5; i++) {
    const { move } = await info();
    assert.match(move.issue, /plafonds/);
    assert.equal(move.retryAt, undefined);
  }
  assert.equal(classC.length, count);
  assert.deepEqual(deletes, []);
  flags.cap = false;
  await status(admin(url, { action:"resume", moveId, background:true }),200);
  await eventually(() => deletes.length === 1);
  await eventually(async () => (await info()).lastMove?.percent === 100);
});

test("Réponse B2 perdue · aucune suppression de la nouvelle version au même chemin", async t => {
  const { admin, create, version, flags, deletes, versions, classC } = await isolated(t);
  version("ancien/film.txt", "Projet");
  const { id } = await (await status(create("ancien", {bucket:"bucket-demo",alias:"GIT"}),201)).json();
  const move = (action = "next") => admin("storage/move?project=" + id, { action, folder:"ancien", repo });
  let state = await (await status(move("start"), 202)).json();
  for (let i=0; i<10 && state.phase !== "clean"; i++)
    state = await (await status(move(), 202)).json();
  assert.equal(state.phase, "clean");
  flags.lostDelete = true;
  await status(move(), 502);
  flags.lostDelete = false;
  assert.deepEqual(deletes, ["1"]);
  version("ancien/film.txt", "Nouvelle version");
  versions[0].fileId = "autre";
  const count = classC.length;
  assert.equal((await (await status(move(), 202)).json()).cleaned, 1);
  assert.deepEqual(classC.slice(count), ["b2_list_file_versions"]);
  await status(move(), 409);
  assert.deepEqual(deletes, ["1"]);
  assert.equal(versions[0].fileId, "autre");
  await status(move("keep"), 200);
});

test("Stockage exclusif et index persistant · aucune requête au fournisseur désactivé", async t => {
  const {create,admin,key,flags,version,classC,mock} = await isolated(t);
  const a = (await (await status(create("gitseul"),201)).json()).id;
  const token = await key(a);
  await status(call("/api/start?role=A&project="+a,{method:"POST",token}),200);
  await status(call("/api/storage?path=readme.md",{method:"POST",body:"Git",token}),201);
  await status(call("/api/storage?path=x&source=b2",{token}),403);
  const index = (id,source,extra="")=>admin("storage/index?project="+id+"&source="+source+extra);
  await status(index(a,"github"),200);
  await status(index(a,"b2"),403);
  assert.ok(flags.hosts.every(h=>h==="api.github.com"));
  flags.hosts.length=0;
  version("b2seul/doc.txt","B2");
  const b = (await (await status(create("b2seul",{storage:"b2",bucket:"bucket-demo",alias:"GIT"}),201)).json()).id;
  const brain=await key(b);
  await status(call("/api/storage?path=x&source=github",{token:brain}),403);
  await status(index(b,"github"),403);
  const paths=async (extra="")=>(await (await status(index(b,"b2",extra),200)).json()).items.map(f=>f.path);
  assert.deepEqual(await paths(),["doc.txt"]);
  const n=classC.length;
  version("b2seul/nouveau.txt","Externe");
  await mf.setOptions(options(bindings,mock));
  assert.deepEqual(await paths(),["doc.txt"]);
  assert.equal(classC.length,n);
  assert.deepEqual(await paths("&refresh=1"),["doc.txt","nouveau.txt"]);
  assert.equal(await (await status(call("/api/storage?path=doc.txt",{token:brain}),200)).text(),"B2");
  assert.ok(flags.hosts.every(h=>h.includes("backblaze")));
});

test("Projet mixte · règles, doublon daté, pièces jointes, tri explicite et cloisonnement",async t=>{
  const {create,admin,key,version,refs,versions}=await isolated(t);
  const base={bucket:"bucket-demo",alias:"GIT",storage:"both",githubRepo:repo};
  const {id}=await (await status(create("mix",base),201)).json();
  assert.ok(refs.has("projet-mix"));
  const token=await key(id), muse=await key(id,"B");
  const get=path=>call("/api/storage?"+path,{token});
  const put=(path,body)=>call("/api/storage?path="+path,{token,method:"POST",body});
  const info=async()=>(await (await admin("events?project="+id)).json()).project;
  assert.equal((await info()).storage,"both");
  assert.equal((await (await status(put("docs/a.md","Documentation"),201)).json()).source,"github");
  assert.equal((await (await status(put("livrables/video.mp4","Vidéo"),201)).json()).source,"b2");
  version("mix/docs/a.md","Autre");
  version("mix/ancien.md","À classer");
  version("mix-bis/secret.md","Non");
  for (const source of ["b2","github"]) {
    const list=await (await status(get("source="+source),200)).json();
    assert.ok(list.items.some(f=>f.path==="docs/a.md"));
    assert.ok(!JSON.stringify(list).includes("secret.md"));
    const meta=await (await status(admin("storage/meta?project="+id+"&path=docs/a.md&source="+source),200)).json();
    assert.ok(meta.edited>0);
    const expected=source==="github"?"Documentation":"Autre";
    assert.equal(await (await status(get("path=docs/a.md&source="+source),200)).text(),expected);
    const {items:[item]}=await (await status(admin("messages?project="+id,{storage:[{path:"docs/a.md",source,size:meta.size}]}),201)).json();
    assert.equal(await (await status(call("/api/files/"+item.id,{token}),200)).text(),expected);
  }
  await status(get("path=docs/a.md"),409);
  await status(get("path=../mix-bis/secret.md"),400);
  await status(call("/api/bucket?path=mix-bis/secret.md",{token}),403);
  const sort=(event,path,from="b2",auth=token)=>call("/api/storage/sort",{token:auth,method:"POST",data:{event,path,from,to:from==="b2"?"github":"b2"}});
  await status(sort(42,"ancien.md"),403);
  const request = await (await status(admin("storage/sort?project="+id,{confirm:true,instructions:"Trier les fichiers"}),200)).json();
  const event=request.routing.request;
  assert.ok(event);
  await status(sort(event,"ancien.md","b2",muse),403);
  await status(sort(event,"docs/a.md"),409);
  await status(sort(event,"ancien.md"),200);
  assert.equal(versions.find(v=>v.fileName==="mix/ancien.md").action,"hide");
  assert.equal(await (await status(get("path=ancien.md"),200)).text(),"À classer");
  await status(put("rendu.txt","Résultat"),201);
  await status(sort(event,"rendu.txt","github"),200);
  assert.equal(await (await status(get("path=rendu.txt"),200)).text(),"Résultat");
  await status(get("path=rendu.txt&source=github"),404);
  await status(admin("storage/sort?project="+id,{action:"cancel"}),200);
  await status(sort(event,"rendu.txt"),403);
  assert.equal(versions.find(v=>v.fileName.includes("secret.md")).action,"upload");
});

test("Ajouter GitHub à un projet B2 ou B2 à GitHub conserve la source et applique la règle personnalisée",async t=>{
  const {create,admin,key,version,refs}=await isolated(t);
  const b2={bucket:"bucket-demo",alias:"GIT"};
  for (const folder of ["debutb2","debutgit"]) {
    const {id}=await (await status(create(folder,folder==="debutb2"?b2:{storage:"github"}),201)).json();
    const before=refs.get("projet-"+folder);
    if(!before)version(folder+"/manuel.md","Existant");
    await status(admin("project?project="+id,{title:"Test",mode:"auto",objective:"Essai",folder,
      ...b2, storage:"both",githubRepo:repo,rule:"custom",custom:"b2: docs/, *.md\ngithub: *"}),200);
    if(before)assert.equal(refs.get("projet-"+folder),before);
    const token=await key(id);
    const put=path=>call("/api/storage?path="+path,{token,method:"POST",body:"Test"});
    assert.equal((await (await status(put("docs/test.txt"),201)).json()).source,"b2");
    assert.equal((await (await status(put("pic.jpg"),201)).json()).source,"github");
    if(!before)assert.equal(await (await status(call("/api/storage?path=manuel.md",{token}),200)).text(),"Existant");
  }
});

test("Copie sélective depuis un projet mixte · choix de la bonne version par chemin",async t=>{
  const {create,admin,key,version,flags}=await isolated(t);
  version("duo/guide.txt","B2");
  const {id}=await (await status(create("duo",{storage:"both",githubRepo:repo,bucket:"bucket-demo",alias:"GIT"}),201)).json();
  const token=await key(id);
  await status(call("/api/storage?path=guide.txt&source=github",{token,method:"POST",body:"Git"}),201);
  for(const source of ["github","b2"]) await status(call("/api/storage?source="+source,{token}),200);
  const guide=await (await status(call("/api/guide?topic=storage",{token}),200)).json();
  assert.match(guide.guide,/POST \/api\/storage\/sort/);
  assert.match(guide.guide,/projet-duo/);
  for(const source of ["github","b2"]) {
    const draft={title:"Copie",objective:"Vérifier",folder:"copie-"+source,mode:"auto",storage:"github",
      history:{through:null,files:[],bucketFiles:["guide.txt"],sources:{"guide.txt":source}}};
    const {ticket}=await (await status(admin("projects?project="+id,draft),202)).json();
    const copy=await (await status(admin("projects/import?project="+id,{ticket}),201)).json();
    const read=await status(admin("storage?project="+copy.id+"&path=guide.txt"),200);
    assert.equal(await read.text(),source==="github"?"Git":"B2");
  }
  assert.ok(flags.hosts.length);
});

test(
  "PJ par blocs · archive de plus de 90 Mio sur GitHub puis fichier B2, sans fuite entre fournisseurs",
  { timeout: 120000 },
  async (t) => {
    const { create, admin, cookie, key, flags, lfs, versions, refs, commits, trees } = await isolated(t);
    flags.limit = 32 * 1024 * 1024;
    flags.putSizes = [];
    for (const storage of ["github", "b2"]) {
      const folder = "blocs-" + storage;
      const cfg = storage === "github" ? { storage } : { storage, bucket: "bucket-demo", alias: "GIT" };
      flags.hosts = [];
      const { id } = await (await status(create(folder, cfg), 201)).json();
      const token = await key(id);
      const path = "pièces-jointes/test/assets_medierat_aide.7z";
      const size = (storage === "github" ? 91 : 5) * 1024 * 1024 + 53;
      const start = "storage/upload?project=" + id;
      await status(admin(start, { path: "../autre", size }), 400);
      await status(admin(start, { path, size, source: storage === "github" ? "b2" : "github" }), 403);
      await status(admin(start, { path, size: 2_000_000_001 }), 413);
      const cancelled = await (await status(admin(start, { path, size }), 200)).json();
      await status(admin(start + "&ticket=" + cancelled.ticket + "&cancel", {}), 200);
      await status(admin(start + "&ticket=" + cancelled.ticket + "&finish", {}), 404);
      const { ticket, chunk } = await (await status(admin(start, { path, size }), 200)).json();
      const url = start + "&ticket=" + ticket;
      await status(
        call("/admin/" + url + "&finish", { method: "POST", cookie: await login(), data: {} }),
        404,
      );
      await status(admin("storage/upload?project=1&ticket=" + ticket + "&finish", {}), 404);
      const send = (offset, body) =>
        call("/admin/" + url + "&offset=" + offset, { cookie, method: "POST", body });
      await status(send(1, "a"), 409);
      await status(send(0, "a"), 400);
      await status(admin(url + "&finish", {}), 409);
      const expected = createHash("sha256");
      for (let offset = 0; offset < size; offset += chunk) {
        const bytes = Buffer.alloc(Math.min(chunk, size - offset), 1 + offset / chunk);
        expected.update(bytes);
        const ack = await (await status(send(offset, bytes), 200)).json();
        assert.equal(ack.offset, offset + bytes.length);
      }
      const branch = "projet-" + folder;
      const before = refs.get(branch);
      let result;
      for (let i = 0; i < 10; i++) {
        const step = await admin(url + "&finish=1&step=1", {});
        if (step.status !== 202) {
          result = await (await status(step, 201)).json();
          break;
        }
        assert.equal(refs.get(branch), before);
        const progress = await step.json();
        assert.equal(progress.pending, true);
        assert.ok(progress.verifiedBytes < size);
      }
      assert.equal(result.path, path);
      assert.equal(result.size, size);
      await status(admin(url + "&finish", {}), 404);
      const oid = expected.digest("hex");
      if (storage === "github") {
        assert.deepEqual(
          flags.putSizes,
          [64, 32, 32, 27].map((n, i) => n * 1024 * 1024 + (i === 3 ? 53 : 0)),
        );
        assert.equal(lfs.size, 3);
        const tree = trees.get(commits.get(refs.get(branch)).tree.sha);
        assert.deepEqual(
          tree.map((f) => f.path).sort(),
          [".gitattributes", path + ".001", path + ".002", path + ".003"].sort(),
        );
        const list = await (await status(call("/api/storage", { token }), 200)).json();
        assert.deepEqual(
          list.items.map((f) => [f.path, f.size]),
          [[path, size]],
        );
        const put = (name, body) =>
          call("/api/storage?path=" + encodeURIComponent(name), { method: "POST", token, body });
        await status(put(path + ".001", "conflit"), 409);
        await status(put("autre.txt", "autre"), 201);
        await status(
          admin("github/agents?project=" + id, {
            repo,
            folder,
            confirm: true,
            revision: null,
            action: "grant",
            deployKey: temporaryKey(),
          }),
          200,
        );
      } else assert.equal(versions.at(-1).fileName, folder + "/" + path);
      const message = await (
        await status(admin("messages?project=" + id, { text: "archive", storage: [result] }), 201)
      ).json();
      const response = await status(call("/api/files/" + message.items[0].id, { token }), 200);
      const digest = createHash("sha256");
      for await (const bytes of response.body) digest.update(bytes);
      assert.equal(digest.digest("hex"), oid);
      if (storage === "github") {
        await status(
          call("/api/storage?path=" + encodeURIComponent(path), {
            method: "POST",
            token,
            body: "court",
          }),
          201,
        );
        const tree = trees.get(commits.get(refs.get(branch)).tree.sha);
        assert.deepEqual(tree.map((f) => f.path).sort(), ["autre.txt", path].sort());
      }
      assert.ok(
        flags.hosts.every((h) =>
          storage === "github" ? !h.includes("backblaze") : h.includes("backblaze"),
        ),
      );
    }
  },
);

test(
  "Volumes Git LFS · refus anticipé, relecture avant publication et aperçu à cheval sur deux volumes",
  { timeout: 60000 },
  async (t) => {
    const { create, admin, cookie, flags, refs } = await isolated(t);
    const { id } = await (await status(create("film-coupe"), 201)).json();
    const path = "pièces-jointes/film.mp4",
      size = 10 * 1024 * 1024;
    const start = "storage/upload?project=" + id;
    const { ticket, chunk } = await (await status(admin(start, { path, size }), 200)).json();
    const url = start + "&ticket=" + ticket;
    for (let offset = 0; offset < size; offset += chunk) {
      const body = Buffer.alloc(Math.min(chunk, size - offset), 1 + offset / chunk);
      if (!offset) body.write("ftyp", 4);
      await status(call("/admin/" + url + "&offset=" + offset, { cookie, method: "POST", body }), 200);
    }
    flags.early = true;
    const head = refs.get("projet-film-coupe");
    const next = () => admin(url + "&finish=1&step=1", {});
    assert.equal((await (await status(next(), 202)).json()).verifiedBytes, 0);
    flags.corruptLfs = true;
    await status(next(), 409);
    assert.equal(refs.get("projet-film-coupe"), head);
    flags.corruptLfs = false;
    await status(next(), 202);
    await status(next(), 202);
    await status(next(), 201);
    const range = "bytes=" + (chunk - 2) + "-" + (chunk + 1);
    const partial = await status(
      call("/admin/storage?preview=1&project=" + id + "&path=" + encodeURIComponent(path), {
        cookie,
        headers: { Range: range },
      }),
      206,
    );
    assert.deepEqual([...new Uint8Array(await partial.arrayBuffer())], [1, 1, 2, 2]);
  },
);

test("Reprise des blocs après reconnexion, y compris les volumes vérifiés avant une coupure", async (t) => {
  const { create, admin, cookie, flags } = await isolated(t);
  const { id } = await (await status(create("reprise-blocs"), 201)).json();
  const url = "storage/upload?project=" + id,
    path = "pièces-jointes/a/test.zip";
  const blocks = [1, 2, 3].map((n) => Buffer.alloc(4 * 1024 * 1024, n));
  const hashes = blocks.map((b) => createHash("sha256").update(b).digest("hex")).join("");
  const input = { path, size: 12 * 1024 * 1024, hashes, attachment: true };
  const { ticket, chunk } = await (await status(admin(url, input), 200)).json();
  const route = url + "&ticket=" + ticket;
  const put = (cookie, i, bytes = blocks[i]) =>
    call("/admin/" + route + "&offset=" + i * chunk, { method: "POST", body: bytes, cookie });
  await status(put(cookie, 0), 200);
  const next = await login();
  const post = (path, data) => call("/admin/" + path, { method: "POST", cookie: next, data });
  const pending = async () =>
    (await (await status(call("/admin/" + url, { cookie: next }), 200)).json()).items;
  assert.equal((await pending())[0].offset, chunk);
  await status(post(url, { resume: ticket, hashes: "bad" }), 409);
  assert.equal((await (await status(post(url, { resume: ticket, hashes }), 200)).json()).offset, chunk);
  await status(put(cookie, 1), 404);
  await status(put(next, 1, blocks[0]), 400);
  await status(put(next, 1), 200);
  await status(put(next, 2), 200);
  flags.limit = 6 * 1024 * 1024;
  flags.putSizes = [];
  const finish = () => post(route + "&finish=1&step=1", {});
  await status(finish(), 202);
  await status(finish(), 202);
  assert.equal((await pending())[0].verifiedBytes, chunk);
  await status(post(url, { resume: ticket }), 200);
  await status(finish(), 202);
  await status(finish(), 201);
  assert.equal((await pending())[0].complete, 1);
  await status(finish(), 200);
  assert.deepEqual(flags.putSizes, [3 * chunk, chunk, chunk, chunk]);
  await status(post(route + "&cancel", {}), 200);
  assert.equal((await pending()).length, 0);
});
test("Routage des gros fichiers sur B2 avec seuil et priorité du choix manuel", async (t) => {
  const { create, admin } = await isolated(t);
  const cfg = {
    storage: "both",
    githubRepo: repo,
    bucket: "bucket-demo",
    alias: "GIT",
    rule: "custom",
    custom: "github: *",
    largeMiB: 64,
  };
  const { id } = await (await status(create("seuil", cfg), 201)).json();
  const source = async (size, source) =>
    (
      await (
        await status(admin("storage/upload?project=" + id, { path: "test.bin", size, source }), 200)
      ).json()
    ).source;
  assert.equal(await source(64 * 1024 * 1024), "github");
  assert.equal(await source(64 * 1024 * 1024 + 1), "b2");
  assert.equal(await source(90 * 1024 * 1024, "github"), "github");
});
test("Regroupement par un seul agent après vérification intégrale sans modifier le fil", async (t) => {
  const { create, admin, key, cookie, flags, lfs, refs, trees, commits } = await isolated(t);
  const folder = "fusion",
    path = "pièces-jointes/ab/archive.zip";
  const { id } = await (await status(create(folder), 201)).json();
  const a = await key(id),
    b = await key(id, "B");
  const target = "?project=" + id;
  await status(
    admin("github/agents" + target, {
      repo,
      folder,
      confirm: true,
      revision: null,
      action: "grant",
      deployKey: temporaryKey(),
    }),
    200,
  );
  const bytes = Buffer.alloc(10 * 1024 * 1024, 45);
  const { ticket, chunk } = await (
    await status(admin("storage/upload" + target, { path, size: bytes.length }), 200)
  ).json();
  const url = "storage/upload" + target + "&ticket=" + ticket;
  for (let i = 0; i < bytes.length; i += chunk)
    await status(
      call("/admin/" + url + "&offset=" + i, {
        method: "POST",
        cookie,
        body: bytes.subarray(i, i + chunk),
      }),
      200,
    );
  flags.limit = 5 * 1024 * 1024;
  const saved = await (await status(admin(url + "&finish", {}), 201)).json();
  const message = await (await status(admin("messages" + target, { storage: [saved] }), 201)).json();
  const event = message.items[0].id;
  const item = async () =>
    (await (await status(call("/api/events?event=" + event, { token: a }), 200)).json()).items[0];
  assert.equal((await item()).assemble.parts, 3);
  const act = (token, action, more = {}) =>
    call("/api/github/assemble", { method: "POST", token, data: { action, event, ...more } });
  const claim = async () => (await (await status(act(a, "claim"), 200)).json()).lease;
  const lease = await claim();
  assert.ok(lease);
  assert.equal((await (await act(b, "claim")).json()).status, "busy");
  const head = () => refs.get("projet-" + folder);
  const initial = head();
  const wrong = Buffer.alloc(bytes.length, 99);
  const oid = (buf) => createHash("sha256").update(buf).digest("hex");
  lfs.set("/" + oid(wrong), wrong);
  await status(act(a, "finish", { lease, oid: oid(wrong) }), 409);
  assert.equal(head(), initial);
  lfs.set("/" + oid(bytes), bytes);
  const result = await (
    await status(act(a, "finish", { lease: await claim(), oid: oid(bytes) }), 200)
  ).json();
  assert.equal(result.commit, head());
  assert.deepEqual(
    trees
      .get(commits.get(head()).tree.sha)
      .map((f) => f.path)
      .sort(),
    [".gitattributes", path],
  );
  assert.equal((await item()).assemble, undefined);
  assert.equal((await item()).path, path);
  const file = await status(call("/api/files/" + event, { token: b }), 200);
  assert.ok(bytes.equals(Buffer.from(await file.arrayBuffer())));
});

test("Dossier récursif · fichiers vides et homonymes dans des sous-dossiers sur GitHub et B2", async (t) => {
  const { create, admin, cookie, key } = await isolated(t);
  for (const storage of ["github", "b2"]) {
    const cfg = storage === "github" ? { storage } : { storage, bucket: "bucket-demo", alias: "GIT" };
    const { id } = await (await status(create("arbre-" + storage, cfg), 201)).json();
    const token = await key(id);
    const entries = [
      ["Projet/.keep", ""],
      ["Projet/rendus/été/son/test.txt", "a"],
      ["Projet/autre/test.txt", "b"],
    ];
    for (const [path, content] of entries) {
      const file = Buffer.from(content);
      const query = "path=" + encodeURIComponent(path);
      await status(
        call("/admin/storage?project=" + id + "&" + query, {
          cookie, method: "POST", body: file, headers: { "X-Content-Sha1": hash(file) },
        }),
        201,
      );
      const result = await status(call("/api/storage?" + query, { token }), 200);
      assert.equal(await result.text(), content);
    }
    const index = await status(admin("storage/index?project=" + id + "&source=" + storage + "&refresh=1"), 200);
    const paths = (await index.json()).items.map((f) => f.path);
    assert.deepEqual(paths.sort(), entries.map(([path]) => path).sort());
  }
});
