import { test, after } from "node:test";
import { agentPrompt } from "../src/ui/prompt.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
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
const mf = new Miniflare(options({ ADMIN_USERNAME: username, ADMIN_PASSWORD: password }));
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
async function issue(cookie, agent) {
  const res = await status(call("/admin/tokens/" + agent, { cookie, method: "POST" }), 201);
  return (await res.json()).token;
}

test("La connexion, le salon et l’onglet utilisent les icônes publiques du Worker", async () => {
  const page = await (await status(call("/"), 200)).text();
  assert.equal(page.match(/<img src="\/icon\.svg"/g)?.length, 2);
  for (const [file, type, rel] of [
    ["icon.svg", "image/svg+xml", "icon"],
    ["favicon.ico", "image/x-icon", "icon"],
    ["apple-touch-icon.png", "image/png", "apple-touch-icon"],
  ]) {
    assert.ok(page.includes(`<link rel="${rel}" href="/${file}"`));
    const icon = await status(call("/" + file), 200);
    assert.equal(icon.headers.get("content-type").split(";")[0], type);
    assert.deepEqual(Buffer.from(await icon.arrayBuffer()), readFileSync("src/ui/" + file));
  }
});

test("Le salon distribue le client exact du dépôt et le module des prompts", async () => {
  const client = await status(call("/ia.js"), 200);
  assert.equal(client.headers.get("content-disposition"), 'attachment; filename="ia.js"');
  assert.equal(await client.text(), readFileSync("ia.js", "utf8"));
  const prompts = await status(call("/prompt.js"), 200);
  assert.match(prompts.headers.get("content-type"), /^text\/javascript/);
  assert.equal(await prompts.text(), readFileSync("src/ui/prompt.js", "utf8"));
});

test("Les données sont privées et les requêtes intersites sont refusées", async () => {
  await status(call("/admin/events"), 401);
  await status(call("/api/events?token=bogus"), 401);
  await status(call("/admin/login", { method: "POST", data: { username, password: "invalid" } }), 401);
  await status(
    call("/admin/login", {
      method: "POST",
      data: { username, password },
      headers: { Origin: "https://other.test" },
    }),
    403,
  );
  const cookie = await login();
  await status(call("/api/events", { cookie }), 401);
  await status(call("/admin/tokens/B", { cookie, method: "POST", headers: { "X-Salon": "" } }), 403);
  await status(call("/admin/logout", { cookie, method: "POST" }), 200);
  await status(call("/admin/events", { cookie }), 401);
});

test("Deux IA échangent, pagination, fichier binaire et contrôle des accès", async () => {
  const cookie = await login();
  const a = await issue(cookie, "A");
  const b = await issue(cookie, "B");
  assert.notEqual(a, b);
  await status(call("/admin/events", { token: a }), 401);
  const send = (token, text) =>
    call("/api/messages", { token, method: "POST", data: { agent: "B", text } });
  const first = await (await status(send(a, "Bonjour"), 201)).json();
  assert.equal(first.agent, "A");
  const peer = await (await call("/api/events?after=0", { token: b })).json();
  assert.equal(peer.items.at(-1).text, "Bonjour");
  const answer = await (await status(send(b, "Reçu !"), 201)).json();
  const bytes = randomBytes(1024 * 1024);
  const upload = (name, body) =>
    call("/api/files", {
      method: "POST",
      token: a,
      headers: { "X-File-Name": encodeURIComponent(name) },
      body,
    });
  const file = await (await status(upload("résultat.bin", bytes), 201)).json();
  assert.equal(file.name, "résultat.bin");
  const path = "/api/files/" + file.id;
  await status(call(path), 401);
  const res = await status(call(path, { token: b }), 200);
  assert.match(
    res.headers.get("content-disposition"),
    /attachment; filename\*=UTF-8''r%C3%A9sultat.bin/,
  );
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  await status(call("/admin/files/" + file.id, { cookie }), 200);
  const history = await (await call("/admin/events?limit=2", { cookie })).json();
  assert.deepEqual(history.items, [answer, file]);
  assert.equal(history.more, true);
  assert.ok(!JSON.stringify(history).includes(a));
  const next = await (await call("/api/events?after=" + first.id + "&limit=1", { token: a })).json();
  assert.deepEqual(next.items, [answer]);
  assert.equal(next.more, true);
  const old = await (await call("/api/events?before=" + answer.id, { token: a })).json();
  assert.equal(old.items.at(-1).id, first.id);
  await status(upload("large.bin", Buffer.alloc(bytes.length + 1)), 413);
  await status(upload("../test", bytes.subarray(0, 20)), 400);
  await status(send(a, "  "), 400);
  await status(send(a, "a".repeat(8001)), 400);
  await status(call("/api/events?after=-1", { token: a }), 400);
  const replacement = await issue(cookie, "A");
  await status(call(path, { token: a }), 401);
  await status(call("/api/me", { token: replacement }), 200);
  await status(call("/admin/tokens/B", { cookie, method: "DELETE" }), 200);
  await status(call("/api/me", { token: b }), 401);
  await status(call("/api/me", { token: replacement }), 200);
});

test("Les envois concurrents conservent leur ordre et leurs identifiants", async () => {
  const cookie = await login();
  const tokens = await Promise.all(["A", "B"].map((id) => issue(cookie, id)));
  const batch = await Promise.all(
    Array.from({ length: 12 }, async (_, i) => {
      const res = await status(
        call("/api/messages", { method: "POST", token: tokens[i % 2], data: { text: "test " + i } }),
        201,
      );
      return res.json();
    }),
  );
  assert.equal(new Set(batch.map((item) => item.id)).size, 12);
  const list = await (await call("/admin/events?limit=12", { cookie })).json();
  assert.deepEqual(
    list.items,
    batch.sort((a, b) => a.id - b.id),
  );
});

test("Statut persistant, les deux modes bloquent les questions sans couper le salon", async () => {
  const cookie = await login();
  const a = await issue(cookie, "A");
  const b = await issue(cookie, "B");
  const set = (mode) => call("/admin/status", { cookie, method: "POST", data: { mode } });
  const ask = (token) =>
    call("/api/questions", { token, method: "POST", data: { text: "Une question ?" } });
  assert.equal((await (await call("/api/status", { token: a })).json()).mode, "online");
  await status(set("wrong"), 400);
  await status(call("/admin/status", { token: a, method: "POST", data: { mode: "offline" } }), 401);
  await status(
    call("/admin/status", {
      cookie,
      method: "POST",
      headers: { Origin: "https://other.test" },
      data: { mode: "offline" },
    }),
    403,
  );
  for (const mode of ["dnd", "offline"]) {
    await status(set(mode), 200);
    const info = await (await call("/api/status", { token: b })).json();
    assert.equal(info.available, false);
    assert.equal(info.mode, mode);
    const elsewhere = await login();
    assert.equal((await (await call("/admin/events", { cookie: elsewhere })).json()).inbox.mode, mode);
    await status(ask(a), 409);
    await status(ask(b), 409);
    await status(
      call("/api/messages", { method: "POST", token: b, data: { text: "Envoi normal" } }),
      201,
    );
    await status(
      call("/api/files", {
        method: "POST",
        token: a,
        headers: { "X-File-Name": "test.txt" },
        body: "Test",
      }),
      201,
    );
  }
  await status(set("online"), 200);
  const q = await (await status(ask(a), 201)).json();
  assert.equal(q.answer, null);
  assert.equal(q.agent, "A");
  assert.equal(q.kind, "text");
  const resource = "/api/questions/" + q.id;
  await status(call(resource, { token: b }), 200);
  await status(call(resource), 401);
  assert.equal((await (await call("/api/questions", { token: b })).json()).items[0].id, q.id);
  assert.equal((await (await call("/admin/events", { cookie })).json()).inbox.pending, 1);
  const reply = (text) =>
    call("/admin/questions/" + q.id + "/answer", { method: "POST", cookie, data: { text } });
  await status(reply(" "), 400);
  const results = await Promise.all([reply("Oui"), reply("Non")]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const answer = await (await status(call(resource, { token: a }), 200)).json();
  assert.ok(["Oui", "Non"].includes(answer.answer.text));
  assert.equal((await (await call("/admin/events", { cookie })).json()).inbox.pending, 0);
  const shared = await (await call("/api/events", { token: b })).json();
  const entries = shared.items.filter((item) => item.question === q.id);
  assert.equal(entries.length, 2);
  assert.ok(entries[0].text.includes("@utilisateur " + q.text));
  assert.ok(entries[1].text.includes("@cerveau " + answer.answer.text));
  assert.equal(entries[0].mentioned, false);
});

test("Comparatif partagé, fichiers partagés, choix validé par le serveur", async () => {
  const cookie = await login();
  const a = await issue(cookie, "A");
  const b = await issue(cookie, "B");
  const ask = (data) =>
    call("/api/questions", { token: a, method: "POST", data: { text: "Quel visuel ?", ...data } });
  const upload = async (token, body) =>
    (
      await (
        await status(
          call("/api/files", { token, method: "POST", body, headers: { "X-File-Name": "dessin.png" } }),
          201,
        )
      ).json()
    ).id;
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const x = await upload(a, bytes),
    y = await upload(b, bytes),
    fake = await upload(a, "<svg></svg>");
  await status(ask({ images: [x] }), 400);
  await status(ask({ images: [x, x] }), 400);
  await status(ask({ images: [x, y], choices: ["oui", "non"] }), 400);
  await status(ask({ images: [x, 99999] }), 404);
  await status(ask({ images: [x, fake] }), 415);
  await status(call("/admin/images/" + fake, { cookie }), 415);
  await status(call("/admin/images/" + x, { token: a }), 401);
  const png = await status(call("/admin/images/" + x, { cookie }), 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await png.arrayBuffer()), bytes);
  const q = await (await status(ask({ images: [x, y] }), 201)).json();
  assert.equal(q.kind, "images");
  const answer = "/admin/questions/" + q.id + "/answer";
  await status(call(answer, { token: b, method: "POST", data: { selected: 1 } }), 401);
  await status(call(answer, { cookie, method: "POST", data: { selected: 3 } }), 400);
  await status(
    call(answer, { cookie, method: "POST", data: { selected: 2, fileId: x, text: "Plus clair" } }),
    200,
  );
  const result = await (await call("/api/questions/" + q.id, { token: a })).json();
  assert.deepEqual(result.answer, { selected: 2, label: "dessin.png", fileId: y, text: "Plus clair" });
  assert.deepEqual((await (await status(call("/api/questions/" + q.id, { token: b }), 200)).json()).answer, result.answer);
  await status(ask({ choices: ["A", " A "] }), 400);
  const choice = await (await status(ask({ choices: ["Plan A", "Plan B"] }), 201)).json();
  const done = await (
    await status(
      call("/admin/questions/" + choice.id + "/answer", {
        cookie,
        method: "POST",
        data: { selected: 1 },
      }),
      200,
    )
  ).json();
  assert.deepEqual(done.answer, { text: "", selected: 1, label: "Plan A" });
  const list = await (await call("/admin/questions?state=answered", { cookie })).json();
  assert.equal(list.items[0].id, choice.id);
  const page = await (await call("/api/questions?before=" + choice.id, { token: a })).json();
  assert.equal(page.items[0].id, q.id);
});

test("La boîte limite chaque IA indépendamment et supporte la révocation", async () => {
  const cookie = await login();
  const a = await issue(cookie, "A"),
    b = await issue(cookie, "B");
  const ask = (token) => call("/api/questions", { token, method: "POST", data: { text: "Quand ?" } });
  for (let i = 0; i < 10; i++) await status(ask(a), 201);
  await status(ask(a), 429);
  await status(ask(b), 201);
  await issue(cookie, "A");
  await status(ask(a), 401);
  await status(call("/api/questions", { token: a }), 401);
});

test("Chaque conversation isole les accès, les fichiers, les notes et les réponses", async () => {
  const cookie = await login();
  const admin = (path, data, project = 1) =>
    call("/admin/" + path + "?project=" + project, {
      cookie,
      ...(data ? { method: "POST", data } : {}),
    });
  const post = (path, token, data) => call("/api/" + path, { method: "POST", token, data });
  const get = (path, token) => call("/api/" + path, { token });
  const defaults = { title: "Clip", folder: "clip", objective: "Livrer une vidéo", mode: "review" };
  for (const bad of [{ objective: " " }, { mode: "libre" }, { folder: "../tmp" }, { folder: "a/b" }])
    await status(admin("projects", { ...defaults, ...bad }), 400);
  await status(admin("projects", { ...defaults, bucket: "campagne", alias: "TEST" }), 409);
  const { id } = await (await status(admin("projects", defaults), 201)).json();
  await status(admin("projects", defaults), 409);
  await status(admin("project", { ...defaults, folder: "autre" }, id), 409);
  const token = async (role, room) =>
    (await (await status(admin("tokens/" + role, {}, room), 201)).json()).token;
  const a = await token("A", id),
    b = await token("B", id),
    other = await token("A", 1);
  assert.equal((await (await get("me", a)).json()).project, id);
  assert.equal((await (await get("project", b)).json()).objective, defaults.objective);
  await status(get("events?project=1", a), 403);
  await status(get("storage", a), 409);
  assert.deepEqual((await (await get("events", a)).json()).items, []);
  const event = await (await status(post("messages", a, { text: "Produis un clip" }), 201)).json();
  assert.deepEqual(
    (await (await get("watch", b)).json()).items.map((row) => row.id),
    [event.id],
  );
  await status(get("watch", a), 403);
  await status(post("seen", a, { event: event.id }), 403);
  await status(post("seen", b, { event: event.id }), 200);
  assert.equal((await (await get("watch", b)).json()).items.length, 0);
  const file = await (
    await status(
      call("/api/files", {
        method: "POST",
        token: b,
        headers: { "X-File-Name": "clip.mp4" },
        body: "0000ftypisom",
      }),
      201,
    )
  ).json();
  await status(get("files/" + file.id, other), 404);
  await status(admin("files/" + file.id), 404);
  await status(admin("images/" + file.id), 404);
  await status(get("files/" + file.id, a), 200);
  const q = await (await status(post("questions", a, { text: "Format ?" }), 201)).json();
  await status(get("questions/" + q.id, other), 404);
  await status(admin("questions/" + q.id + "/answer", { text: "Oui" }), 404);
  assert.equal((await (await admin("events", null, id)).json()).inbox.pending, 1);
  await status(admin("questions/" + q.id + "/answer", { text: "16:9" }, id), 200);
  const note = { name: "REPRISE.md", text: "# Étape suivante" };
  await status(post("notes", b, note), 403);
  await status(post("notes", a, { ...note, name: "../secret.md" }), 400);
  await status(post("notes", a, note), 200);
  await status(get("notes", b), 403);
  await status(get("notes?name=REPRISE.md", other), 404);
  assert.equal((await (await get("notes?name=REPRISE.md", a)).json()).text, note.text);
  await status(post("state", b, { state: "done" }), 403);
  await status(post("state", a, { state: "done" }), 409);
  await status(post("state", a, { state: "review" }), 200);
  await status(post("state", a, { state: "running" }), 409);
  await status(post("state", a, { state: "approve" }), 409);
  await status(admin("state", { state: "approve" }, id), 200);
  await status(post("state", a, { state: "running" }), 200);
  await status(post("state", a, { state: "done" }), 200);
  await status(admin("state", { state: "ready" }, id), 200);
  await status(admin("state", { state: "paused" }, id), 200);
  await status(post("state", a, { state: "running" }), 409);
  await token("A", id);
  await status(get("me", a), 401);
  await status(get("me", other), 200);
  await status(get("me", b), 200);
});

test("Le contexte de reprise reste privé et ne démarre pas une session", async () => {
  const cookie = await login();
  const data = { title: "Lune", folder: "lune", objective: "Préparer un plan", mode: "plan" };
  const { id } = await (await status(call("/admin/projects", { method: "POST", cookie, data }), 201)).json();
  const grant = async (agent) => (await (await status(
    call("/admin/tokens/" + agent + "?project=" + id, { cookie, method: "POST" }), 201,
  )).json()).token;
  const a = await grant("A"), b = await grant("B");
  const read = async (token) => (await status(call("/api/context", { token }), 200)).json();
  const post = (path, token, data) => call("/api/" + path, { method: "POST", token, data });
  const first = await read(a);
  assert.equal(first.project.state, "ready");
  assert.equal(first.checkpoint, null);
  await status(post("notes", a, { name: ["REPRISE.md"], text: "invalide" }), 400);
  await status(post("notes", a, { name: "REPRISE.md", text: "# Revoir les plans" }), 200);
  await status(post("messages", b, { text: "Échange partagé" }), 201);
  await status(post("questions", b, { text: "Question Muse" }), 201);
  await status(post("questions", a, { text: "Question Cerveau" }), 201);
  await status(call("/api/context", { token: b }), 403);
  const resume = await read(await grant("A"));
  assert.equal(resume.project.id, id);
  assert.equal(resume.project.session, undefined);
  assert.equal(resume.checkpoint.text, "# Revoir les plans");
  assert.deepEqual(resume.notes.map(n => n.name), ["REPRISE.md"]);
  assert.equal(resume.events.items[0].text, "Échange partagé");
  assert.equal(resume.events.items.filter(e => e.question).length, 2);
  assert.deepEqual(resume.questions.items.map(q => q.text), ["Question Cerveau", "Question Muse"]);
  const other = await read(await issue(cookie, "A"));
  assert.equal(other.checkpoint, null);
  assert.doesNotMatch(JSON.stringify(other), /Revoir les plans|Échange partagé|Question Cerveau/);
  const admin = await (await call("/admin/events?project=" + id, { cookie })).json();
  assert.equal(admin.project.session.calls, 3);
});

test("L’administrateur publie pour les deux IA, même en mode ne pas déranger", async () => {
  const cookie = await login();
  const method = "POST";
  const data = { title: "Mise en scène", objective: "Produire un court métrage", mode: "review", folder: "film" };
  const { id } = await (await status(call("/admin/projects", { method, cookie, data }), 201)).json();
  const project = "?project=" + id;
  const post = (path, data) => call("/admin/" + path + project, { method, cookie, data });
  const a = (await (await status(post("tokens/A"), 201)).json()).token;
  const b = (await (await status(post("tokens/B"), 201)).json()).token;
  const other = await issue(cookie, "B");
  await status(post("status", { mode: "dnd" }), 200);
  const text = "Utilisez ces références";
  await status(post("messages", { text: "Bonjour", agent: "A" }), 201);
  const form = new FormData();
  form.set("text", text);
  form.append("file", new Blob(["paysage"]), "forêt.txt");
  form.append("file", new Blob([new Uint8Array([0, 255, 17])]), "son.bin");
  const encoded = new globalThis.Response(form);
  const result = await status(call("/admin/messages" + project, {
    cookie, method, body: await encoded.arrayBuffer(),
    headers: { "Content-Type": encoded.headers.get("content-type") },
  }), 201);
  const { items: [first, second] } = await result.json();
  assert.equal(first.text, text);
  assert.equal(second.text, null);
  assert.equal(first.name, "forêt.txt");
  assert.equal(first.batch, first.id);
  assert.equal(second.batch, first.id);
  const admin = await (await call("/admin/events" + project, { cookie })).json();
  assert.equal(admin.project.state, "ready");
  assert.equal(admin.project.last, null);
  assert.equal(admin.items.length, 3);
  assert.ok(admin.items.every(item => item.agent === "admin"));
  for (const token of [a, b]) {
    const events = await (await call("/api/events", { token })).json();
    assert.deepEqual(events.items, admin.items);
    const file = await status(call("/api/files/" + second.id, { token }), 200);
    assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [0, 255, 17]);
  }
  const link = "/admin/files/" + first.id;
  assert.equal(await (await status(call(link + project, { cookie }), 200)).text(), "paysage");
  await status(call(link, { cookie }), 404);
  await status(call("/api/files/" + first.id, { token: other }), 404);
  const watch = async () => (await (await call("/api/watch", { token: b })).json()).items;
  assert.deepEqual((await watch()).map(i => i.id), admin.items.map(i => i.id));
  await status(call("/api/seen", { method, token: b, data: { event: second.id } }), 200);
  assert.deepEqual(await watch(), []);
  const fake = await status(call("/api/messages", { token: b, method, data: { agent: "admin", text } }), 201);
  assert.equal((await fake.json()).agent, "B");
});

test("Accès, validation et rejet intégral des messages invalides sans bucket", async () => {
  const cookie = await login();
  const method = "POST", url = "/admin/messages";
  const post = data => call(url, { method, cookie, data });
  const before = await (await call("/admin/events", { cookie })).json();
  await status(call(url, { token: await issue(cookie, "B"), method, data: { text: "test" } }), 401);
  await status(call(url, { cookie, method, headers: { Origin: "https://ailleurs.test" } }), 403);
  await status(post({ text: "  " }), 400);
  await status(post({ text: "x".repeat(8001) }), 400);
  await status(post({ storage: Array(6).fill({ path: "x.txt", size: 2 }) }), 400);
  await status(post({ storage: [{ path: "x.txt", size: 2 }] }), 409);
  await status(call("/admin/storage?path=x", { cookie, method, body: "abc" }), 409);
  const form = new FormData();
  form.set("text", "Ne pas publier");
  form.append("file", new Blob(["ok"]), "ok.txt");
  form.append("file", new Blob([new Uint8Array(1048577)]), "grand.bin");
  const encoded = new globalThis.Response(form);
  await status(call(url, {
    cookie, method, body: await encoded.arrayBuffer(),
    headers: { "Content-Type": encoded.headers.get("content-type") },
  }), 413);
  const after = await (await call("/admin/events", { cookie })).json();
  assert.deepEqual(after.items, before.items);
});

test("Veille persistante, file de production, travail en parallèle et arrêt par projet", async () => {
  const cookie = await login();
  const post = (path, token, data) => call("/api/" + path, { method: "POST", token, data });
  const read = async (path, token) => (await status(call("/api/" + path, { token }), 200)).json();
  const admin = (path, data) => call("/admin/" + path, { method: "POST", cookie, data });
  const { id } = await (await status(admin("projects", {
    title: "Production", mode: "auto", folder: "cinema", objective: "Animer le générique",
  }), 201)).json();
  const suffix = "?project=" + id;
  const issueFor = async role => (await (await admin("tokens/" + role + suffix)).json()).token;
  const a = await issueFor("A"), b = await issueFor("B"), other = await issue(cookie, "B");
  const start = await (await status(post("start?role=A", a), 200)).json();
  assert.equal(start.bucket, null);
  assert.deepEqual(start.jobs, []);
  const brief = { ref: "GEN-1", kind: "video", brief: "Panoramique, 5 s" };
  await status(post("jobs", b, brief), 403);
  const job = await (await status(post("jobs", a, brief), 201)).json();
  const path = "jobs/" + job.id;
  assert.equal((await (await post("jobs", a, brief)).json()).id, job.id);
  await status(post("jobs", a, { ...brief, brief: "Autre" }), 409);
  await status(call("/api/" + path, { token: other }), 404);
  assert.equal((await read("watch", b)).pollSeconds, 90);
  const muse = await (await status(post("start?role=B", b), 200)).json();
  assert.equal(muse.watch.brain.status, "active");
  assert.equal((await read("project", b)).brain.lastActivityAt, muse.watch.brain.lastActivityAt);
  assert.equal((await read("watch", b)).brain.disconnected, false);
  await status(post("seen", b, { event: job.id }), 200);
  assert.equal((await read("watch", b)).jobs[0].state, "queued");
  await status(post(path, a, { state: "running" }), 403);
  await status(post(path, b, { state: "running" }), 200);
  await status(post(path, b, { state: "running" }), 409);
  await status(post("notes", a, { name: "REPRISE.md", text: "Montage en cours" }), 200);
  assert.equal((await read("context", a)).jobs[0].state, "running");
  await status(post("state", a, { state: "done" }), 409);
  await status(call("/admin/muse" + suffix, { token: b, method: "POST", data: { stop: true } }), 401);
  await status(admin("muse" + suffix, { stop: true }), 200);
  assert.equal((await read("watch", b)).stop, true);
  assert.equal((await read("watch", other)).stop, false);
  assert.equal((await (await post("start", b)).json()).watch.stop, true);
  await status(post(path, b, { state: "failed" }), 409);
  await status(admin("muse" + suffix, { stop: false }), 200);
  assert.equal((await read("watch", b)).jobs[0].state, "running");
  await status(post(path, b, { state: "done", file: job.id }), 400);
  const upload = await status(call("/api/files", { token: b, method: "POST",
    headers: { "X-File-Name": "generique.mp4" }, body: "0000ftypisom" }), 201);
  const file = (await upload.json()).id;
  await status(post(path, b, { state: "done", file }), 200);
  assert.equal((await read(path, a)).file, file);
  assert.deepEqual((await read("watch", b)).jobs, []);
  await status(post("state", a, { state: "done" }), 200);
  assert.equal((await read("watch", b)).stop, false);
});

test("Seul l’admin arrête Muse et Cerveau peut avancer en parallèle puis attendre un fichier précis", async () => {
  const cookie = await login();
  const admin = (path, data) => call("/admin/" + path, { method: "POST", cookie, data });
  const { id } = await (
    await admin("projects", {
      title: "Scène",
      mode: "review",
      folder: "scene",
      objective: "Clip de 6 s",
    })
  ).json();
  const suffix = "?project=" + id;
  const issueFor = async (role) => (await (await admin("tokens/" + role + suffix, {})).json()).token;
  const a = await issueFor("A"),
    b = await issueFor("B");
  const send = (token, path, data) => call("/api/" + path, { token, data, method: "POST" });
  const read = async (token, path) => (await status(call("/api/" + path, { token }), 200)).json();
  await status(call("/api/watch/stream", { token: a }), 403);
  await status(send(a, "messages", { text: "/muse stop" }), 201);
  assert.equal((await read(b, "watch")).stop, false);
  const job = await (
    await status(send(a, "jobs", { ref: "SC01", kind: "video", brief: "Générique" }), 201)
  ).json();
  const path = "jobs/" + job.id;
  await status(send(b, path, { state: "running" }), 200);
  await status(send(b, path + "/progress", { stage: "Encodage", percent: 100 }), 400);
  await status(send(a, path + "/progress", { stage: "Encodage" }), 403);
  await status(send(b, path + "/progress", { stage: "Encodage", percent: 75 }), 200);
  const task = { task: "Monter les titres", next: "Vérifier le raccord" };
  await status(send(a, "work", task), 200);
  const context = await read(a, "context");
  assert.equal(context.work.task, task.task);
  assert.equal(context.jobs[0].percent, 75);
  await status(call("/api/work", { token: b }), 403);
  await status(send(b, "work", task), 403);
  await status(send(a, "state", { state: "review" }), 409);
  const wait = () => send(a, "work", { ...task, waitFor: [job.id] });
  await status(wait(), 200);
  await status(admin("messages" + suffix, { text: "/muse stop" }), 201);
  assert.equal((await read(a, "work")).work.reason, "muse_stopped");
  const stream = await status(call("/api/watch/stream", { token: b }), 200);
  assert.equal(JSON.parse(await stream.text()).stop, true);
  await status(send(b, path + "/progress", { stage: "Rendu" }), 409);
  await status(wait(), 409);
  await status(admin("messages" + suffix, { text: "/muse start" }), 201);
  assert.equal((await read(b, "watch")).jobs[0].stage, "Encodage");
  await status(wait(), 200);
  await status(send(b, path, { state: "failed", detail: "Erreur de rendu" }), 200);
  const work = (await read(a, "work")).work;
  assert.deepEqual(work.waitFor, []);
  assert.equal(work.reason, "failed");
  await status(wait(), 409);
});

test("Muse transmet le solde Flow Music à Cerveau et reste en veille après chaque livraison", async () => {
  const cookie = await login();
  const data = { title: "Flow", folder: "flow", mode: "auto", objective: "Créer la bande sonore" };
  const { id } = await (
    await status(call("/admin/projects", { method: "POST", cookie, data }), 201)
  ).json();
  const key = async (role) =>
    (
      await (
        await status(call("/admin/tokens/" + role + "?project=" + id, { cookie, method: "POST" }), 201)
      ).json()
    ).token;
  const post = (token, path, data) => call("/api/" + path, { method: "POST", token, data });
  const read = async (token, path) => (await status(call("/api/" + path, { token }), 200)).json();
  const a = await key("A"),
    b = await key("B");
  const route = "flow-credits";
  const report = async (body) => (await (await status(post(b, route, body), 201)).json()).flowCredits;
  const start = await (await status(post(b, "start?role=B"), 200)).json();
  assert.equal(start.flowCreditCheck, "start");
  assert.equal((await read(a, route)).flowCredits, null);
  const initial = { reason: "start", remaining: 120, videoRemaining: 0 };
  const launch = async () => (await (await status(post(b, "start?role=B"), 200)).json()).flowCreditCheck;
  await status(post(b, route, { ...initial, videoRemaining: -1 }), 400);
  await status(post(b, route, { ...initial, reason: "generation" }), 400);
  await status(post(a, route, initial), 403);
  for (const remaining of [-1, "500", {}, undefined])
    await status(post(b, route, { reason: "start", remaining }), 400);
  const first = await report(initial);
  assert.equal(first.remaining, 120);
  const entry = (await read(a, "events")).items.find((i) => i.id === first.event);
  assert.match(entry.text, /Google Flow Music.*120 crédits restants\n\[Google Flow\] Vidéo · 0 crédits/);
  assert.equal(await launch(), "start");
  assert.equal((await read(b, "watch")).flowCreditCheck, undefined);
  assert.deepEqual((await (await status(post(a, "start?role=A"), 200)).json()).flowCredits, first);
  const brief = { kind: "instrumental", ref: "FLOW-A", brief: "Piano" };
  const order = async (body) => (await status(post(a, "jobs", body), 201)).json();
  const firstJob = await order(brief);
  assert.equal(firstJob.assignee, "B");
  assert.equal(await launch(), undefined); // En attente
  const c = await key("C");
  assert.equal((await order(brief)).id, firstJob.id);
  await status(post(c, route, initial), 403);
  await status(call("/api/" + route, { token: c }), 403);
  const twinJob = await order({ ...brief, ref: "SON" });
  assert.equal(twinJob.assignee, "C");
  const update = { reason: "generation", remaining: 105.5 };
  await status(post(b, route, { ...update, job: twinJob.id }), 404);
  await status(post(b, route, { ...update, job: firstJob.id }), 409);
  const second = await order({ ...brief, kind: "audio", assignee: "B", ref: "FLOW-B" });
  for (const [job, remaining] of [
    [firstJob, 105.5],
    [second, 0],
  ]) {
    const path = "jobs/" + job.id;
    await status(post(b, path, { state: "running" }), 200);
    assert.equal(await launch(), undefined); // En cours
    const latest = await report({ reason: "generation", remaining, job: job.id });
    const { id: file } = await (
      await status(
        call("/api/files", {
          method: "POST",
          token: b,
          body: "RIFF0000WAVEdata",
          headers: { "X-File-Name": "piano.wav" },
        }),
        201,
      )
    ).json();
    const delivery = await (await status(post(b, path, { state: "done", file }), 200)).json();
    assert.equal(delivery.flowCreditCheck, undefined);
    assert.equal((await read(b, "watch")).stop, false);
    for (const route of ["context", "work", "flow-credits"])
      assert.deepEqual((await read(a, route)).flowCredits, latest);
    assert.equal(latest.remaining, remaining);
    const dashboard = await (await status(call("/admin/events?project=" + id, { cookie }), 200)).json();
    assert.deepEqual(dashboard.project.flowCredits, latest);
    assert.ok(dashboard.items.find((i) => i.id === latest.event).text.includes(job.ref));
    assert.equal(
      (await status(call("/admin/media/" + file + "?project=" + id, { cookie }), 200)).headers.get(
        "Content-Type",
      ),
      "audio/wav",
    );
  }
  assert.equal(await launch(), "start"); // Seule la commande de Twin reste active.
  const missed = await order({ ...brief, ref: "FLOW-C", assignee: "B" });
  await status(post(b, "jobs/" + missed.id, { state: "running" }), 200);
  const failed = await (await status(post(b, "jobs/" + missed.id, { state: "failed" }), 200)).json();
  assert.equal(failed.flowCreditCheck, "generation");
  const unavailable = await report({ reason: "generation", job: missed.id, remaining: null });
  assert.equal(unavailable.remaining, null);
  const messages = async (token) =>
    (await read(token, "events")).items.filter((i) => i.text?.startsWith("[Google Flow Music]"));
  assert.equal((await messages(a)).length, 4);
  assert.equal((await messages(c)).length, 0);
  assert.equal((await read(await issue(cookie, "A"), route)).flowCredits, null);
  await status(call("/admin/muse?project=" + id, { cookie, method: "POST", data: { stop: true } }), 200);
  await status(post(b, route, initial), 409);
  assert.equal((await (await status(post(b, "start?role=B"), 200)).json()).flowCreditCheck, undefined);
});

test("Twin facultatif reçoit sa propre file et livre les sons sans accès au stockage", async () => {
  const cookie = await login();
  const post = (token, path, data) => call("/api/" + path, { token, method: "POST", data });
  const read = async (token, path) => (await status(call("/api/" + path, { token }), 200)).json();
  const { id } = await (
    await status(
      call("/admin/projects", {
        cookie,
        method: "POST",
        data: {
          title: "Bande son",
          folder: "musique",
          objective: "Livrer le son du film",
          mode: "auto",
        },
      }),
      201,
    )
  ).json();
  const admin = (path, data, method = "POST") =>
    call("/admin/" + path + "?project=" + id, { cookie, method, data });
  const key = async (role) => (await (await status(admin("tokens/" + role), 201)).json()).token;
  const a = await key("A"),
    b = await key("B");
  const sound = { ref: "MIX", kind: "song", brief: "Guitare et chant" };
  assert.equal((await read(a, "project")).twinEnabled, false);
  await status(post(a, "jobs", { ...sound, assignee: "C" }), 409);
  const c = await key("C");
  assert.notEqual(c, b);
  assert.equal((await (await status(admin("tokens/C", undefined, "GET"), 200)).json()).token, c);
  await status(post(c, "start?role=A"), 403);
  await status(post(c, "start?role=C&project=1"), 403);
  const start = await (await status(post(c, "start?role=C"), 200)).json();
  assert.equal(start.agent, "C");
  assert.equal(start.project.twinEnabled, true);
  assert.equal(start.project.folder, undefined);
  assert.equal(start.watch.pollSeconds, 180);
  assert.equal(start.watch.brain.status, "ready");
  assert.equal((await read(c, "project")).brain.status, "ready");
  assert.equal(start.watch.reminder, null);
  for (const path of ["context", "work", "bucket", "storage", "notes"])
    await status(call("/api/" + path, { token: c }), 403);
  await status(post(c, "remind", { incident: 1 }), 409);
  await status(post(a, "remind", { incident: 1 }), 403);
  await status(post(a, "start?role=A"), 200);
  assert.equal((await read(c, "watch")).pollSeconds, 90);
  await status(post(c, "jobs", sound), 403);
  await status(post(a, "jobs", { ...sound, assignee: "A" }), 400);
  const order = async (data) => await (await status(post(a, "jobs", data), 201)).json();
  const video = await order({ ref: "FILM", kind: "video", brief: "Rue" });
  const song = await order(sound);
  assert.equal(song.assignee, "C");
  const path = "jobs/" + song.id;
  assert.equal((await order(sound)).id, song.id);
  assert.deepEqual(
    (await read(c, "watch")).jobs.map((j) => j.id),
    [song.id],
  );
  assert.deepEqual(
    (await read(b, "watch")).items.map((j) => j.id),
    [video.id],
  );
  await status(post(c, "seen", { event: video.id }), 400);
  await status(post(c, "seen", { event: song.id }), 200);
  assert.equal((await read(b, "watch")).items.length, 1);
  assert.equal((await read(c, "watch")).items.length, 0);
  await status(post(b, path, { state: "running" }), 404);
  await status(post(c, "jobs/" + video.id, { state: "running" }), 404);
  await status(post(c, path, { state: "running" }), 200);
  await status(post(b, path + "/progress", { stage: "Mixage" }), 404);
  await status(post(c, path + "/progress", { stage: "Mixage", percent: 80 }), 200);
  assert.equal((await read(a, path)).percent, 80);
  const wait = () => post(a, "work", { task: "Montage", next: "Mixer", waitFor: [song.id] });
  await status(wait(), 200);
  await status(admin("messages", { text: "/muse stop" }), 201);
  assert.deepEqual((await read(a, "work")).work.waitFor, [song.id]);
  await status(admin("messages", { text: "/twin stop" }), 201);
  assert.equal((await read(a, "work")).work.reason, "twin_stopped");
  assert.equal((await read(c, "watch")).stop, true);
  await status(wait(), 409);
  await status(post(c, path, { state: "failed" }), 409);
  await status(admin("twin", { stop: false }), 200);
  assert.equal((await read(b, "watch")).stop, true);
  await status(admin("muse", { stop: false }), 200);
  const upload = (token, name, body) =>
    call("/api/files", { method: "POST", token, headers: { "X-File-Name": name }, body });
  await status(upload(c, "faux.wav", "<html>"), 415);
  await status(upload(b, "voix.mp3", "invalide"), 415);
  const done = (file) => post(c, path, { state: "done", file });
  const other = await (await status(upload(a, "voix.mp3", "ID3musique"), 201)).json();
  await status(done(other.id), 400);
  const visual = await (await status(upload(c, "film.mp4", "0000ftypisom"), 201)).json();
  await status(done(visual.id), 400);
  const file = await (await status(upload(c, "son.wav", "RIFF0000WAVEaudio"), 201)).json();
  assert.equal(file.agent, "C");
  await status(wait(), 200);
  await status(done(file.id), 200);
  assert.equal((await read(a, "work")).work.reason, "done");
  const media = await status(admin("media/" + file.id, undefined, "GET"), 200);
  assert.equal(media.headers.get("content-type"), "audio/wav");
  for (const kind of ["image", "video", "sfx", "music", "voice", "audio", "instrumental"])
    assert.equal(
      (await order({ ref: "VAR-" + kind, kind, assignee: "C", brief: "Variante" })).assignee,
      "C",
    );
  assert.equal((await read(b, "jobs")).items.length, 1);
  const active = (await read(c, "watch")).jobs[0];
  assert.equal(active.kind, "sfx");
  await status(post(a, "work", { task: "Test", next: "Mix", waitFor: [active.id] }), 200);
  await status(admin("tokens/C", undefined, "DELETE"), 200);
  await status(call("/api/watch", { token: c }), 401);
  assert.equal((await read(a, "project")).twinEnabled, false);
  assert.equal((await read(a, "work")).work.reason, "twin_stopped");
  await status(post(a, "jobs/" + active.id, { state: "cancelled" }), 200);
});

test("Mentions du fil, veille ciblée, questions communes et productions simultanées", async () => {
  const cookie = await login();
  const data = {
    title: "Mentions",
    folder: "mentions",
    objective: "Produire un son et une image",
    mode: "auto",
  };
  const { id } = await (
    await status(call("/admin/projects", { method: "POST", cookie, data }), 201)
  ).json();
  const admin = (path, data, method = "POST") =>
    call("/admin/" + path + "?project=" + id, { cookie, method, data });
  const key = async (role) => (await (await status(admin("tokens/" + role), 201)).json()).token;
  const a = await key("A"),
    b = await key("B"),
    c = await key("C");
  const read = async (token, path) => (await status(call("/api/" + path, { token }), 200)).json();
  const post = async (token, path, data, code = 201) =>
    (await status(call("/api/" + path, { token, method: "POST", data }), code)).json();
  await status(admin("messages", { text: "@cerveau Lance le projet" }), 201);
  assert.equal((await read(a, "context")).events.items[0].mentioned, true);
  const solo = await post(a, "messages", { text: "@Muse, prépare le son. Merci @muse !" });
  assert.deepEqual(solo.mentions, ["B"]);
  assert.equal((await read(c, "events")).items.at(-1).mentioned, false);
  assert.deepEqual((await read(c, "watch")).items, []);
  await post(c, "seen", { event: solo.id }, 400);
  const duo = await post(a, "messages", { text: "@muse @twin Synchronisez vos livraisons." });
  for (const token of [b, c]) {
    const watch = await read(token, "watch");
    assert.equal(watch.items.at(-1).mentioned, true);
    assert.deepEqual(watch.items.at(-1).mentions, ["B", "C"]);
    assert.deepEqual(watch.jobs, []);
    await post(token, "seen", { event: duo.id }, 200);
  }
  const peer = await post(b, "messages", { text: "@twin Quel format ?" });
  assert.equal((await read(c, "watch")).items[0].id, peer.id);
  await post(c, "seen", { event: peer.id }, 200);
  const job = { ref: "FOLEY", kind: "audio", brief: "@muse Pluie douce" };
  const [sound, image] = await Promise.all([
    post(a, "jobs", job),
    post(a, "jobs", { ref: "STILL", kind: "image", brief: "@twin Un paysage" }),
  ]);
  assert.equal(sound.assignee, "B");
  assert.equal(image.assignee, "C");
  assert.equal((await post(a, "jobs", job)).id, sound.id);
  await post(a, "jobs", { ...job, assignee: "C" }, 400);
  await post(a, "jobs", { ...job, brief: "@muse @twin Bruit" }, 400);
  assert.deepEqual(
    (await read(b, "watch")).jobs.map((j) => j.id),
    [sound.id],
  );
  assert.deepEqual(
    (await read(c, "watch")).jobs.map((j) => j.id),
    [image.id],
  );
  await post(a, "work", { task: "Montage", next: "Mixer", waitFor: [sound.id] }, 200);
  const form = new FormData();
  form.set("text", "@muse Utilise ces deux références.");
  for (const name of ["intro.txt", "fin.txt"]) form.append("file", new Blob([name]), name);
  const encoded = new globalThis.Response(form);
  const batch = await (
    await status(
      call("/admin/messages?project=" + id, {
        cookie,
        method: "POST",
        body: await encoded.arrayBuffer(),
        headers: { "Content-Type": encoded.headers.get("content-type") },
      }),
      201,
    )
  ).json();
  assert.ok(batch.items.every((item) => item.mentions.join() === "B"));
  assert.ok(
    (await read(b, "watch")).items.slice(-2).every((e) => e.mentioned && e.batch === batch.items[0].id),
  );
  assert.ok(!(await read(c, "watch")).items.some((e) => e.batch === batch.items[0].id));
  assert.deepEqual((await read(a, "work")).work.waitFor, [sound.id]);
  await post(b, "messages", { text: "@cerveau Quel niveau de mixage ?" });
  assert.equal((await read(a, "work")).work.reason, "mention");
  const final = await post(a, "messages", { final: true, text: "Prêt." });
  assert.equal(final.text, "@utilisateur Prêt.");
  assert.equal((await post(a, "messages", { final: true, text: final.text })).text, final.text);
  await status(admin("status", { mode: "online" }), 200);
  const q = await post(c, "questions", { text: "@utilisateur Quel son ?", choices: ["A", "B"] });
  await status(admin("questions/" + q.id + "/answer", { selected: 2, text: "Plus clair" }), 200);
  assert.equal((await read(b, "questions/" + q.id)).answer.label, "B");
  const thread = (await read(b, "watch")).items.filter((e) => e.question === q.id);
  assert.equal(thread.length, 2);
  assert.equal(thread[0].text.match(/@utilisateur/g).length, 1);
  assert.ok(thread[1].text.includes("@twin Plus clair"));
  const events = (await (await admin("events", undefined, "GET")).json()).items;
  assert.equal(events.filter((e) => e.mentioned).length, 3);
});

test("Historique du projet, contrôles de veille et pagination des avis système", async () => {
  const cookie = await login();
  const data = {
    title: "Chronologie",
    folder: "chronologie",
    objective: "Livrer le film",
    mode: "review",
  };
  const { id } = await (
    await status(call("/admin/projects", { method: "POST", cookie, data }), 201)
  ).json();
  const admin = (path, data, method = "POST") =>
    call("/admin/" + path + "?project=" + id, { cookie, method, data });
  const key = async (role) => (await (await status(admin("tokens/" + role), 201)).json()).token;
  const a = await key("A"),
    b = await key("B"),
    c = await key("C");
  const history = async () =>
    (await (await status(admin("events", undefined, "GET"), 200)).json()).items;
  const state = (state, code = 200) =>
    status(call("/api/state", { token: a, method: "POST", data: { state } }), code);
  const read = async (token, path) => (await status(call("/api/" + path, { token }), 200)).json();
  await state("running");
  await state("running");
  await state("done", 409);
  await state("review");
  await status(admin("state", { state: "approve" }), 200);
  await state("running");
  await state("done");
  await status(admin("state", { state: "ready" }), 200);
  await status(admin("state", { state: "ready" }), 409);
  await status(admin("state", { state: "paused" }), 200);
  await status(admin("state", { state: "ready" }), 200);
  const entries = await history();
  assert.deepEqual(
    entries.map((row) => row.notice),
    ["online", "review", "done", "online", "done", "resume", "pause", "resume"],
  );
  assert.match(entries[4].text, /terminé le projet/);
  assert.match(entries[5].text, /rouvert le projet/);
  assert.ok(entries.every((e) => e.agent === "system" && !e.mentioned && e.time));
  for (const [role, token] of [
    ["muse", b],
    ["twin", c],
  ]) {
    const before = (await history()).at(-1).id;
    const watch = () => read(token, "watch");
    assert.deepEqual((await watch()).items, []);
    await status(admin(role, { stop: true }), 200);
    await status(admin("messages", { text: "/" + role + " stop" }), 201);
    assert.ok((await watch()).stop);
    await status(admin("messages", { text: "/" + role + " start" }), 201);
    assert.deepEqual((await watch()).items, []);
    await status(admin(role, { stop: false }), 200);
    await watch();
    const page = await read(a, "events?after=" + before + "&limit=3");
    assert.ok(page.more);
    assert.deepEqual(
      page.items.map((row) => row.notice),
      ["online", "pause", "resume"],
    );
    const rest = await read(token, "events?after=" + page.items.at(-1).id);
    assert.deepEqual(
      rest.items.map((row) => row.notice),
      ["online"],
    );
    await status(call("/api/seen", { method: "POST", token, data: { event: rest.items[0].id } }), 400);
  }
  await status(admin("tokens/C", undefined, "DELETE"), 200);
  assert.match((await history()).at(-1).text, /révoqué l’accès de Twin/);
  await status(
    call("/api/messages", {
      token: a,
      method: "POST",
      data: { agent: "system", notice: "done", text: "Imitation" },
    }),
    201,
  );
  const imitation = (await history()).at(-1);
  assert.equal(imitation.agent, "A");
  assert.equal(imitation.notice, undefined);
});

test("Répondre par numéro, joindre des documents et cibler l’auteur sans propager les mentions citées", async () => {
  const { admin, key, read, post, upload } = await newSalon("citations");
  const a = await key("A"), b = await key("B"), c = await key("C");
  const [original] = (await (await status(admin("messages", { text: "@cerveau Une relecture ?" }), 201)).json()).items;
  const single = await (await status(call("/api/files?replyTo=" + original.id, {
    method: "POST", token: a, headers: { "X-File-Name": "annexe.pdf" }, body: "Document",
  }), 201)).json();
  assert.equal(single.replyTo, original.id);
  assert.deepEqual(single.mentions, ["admin"]);
  assert.equal(single.name, "annexe.pdf");
  const fileId = await upload(a, "notes.txt", "Notes de lecture");
  const response = await post(a, "messages", {
    replyTo: "#" + original.id, text: "@muse Voici mes notes.", attachments: [{ fileId, label: "Corrections" }],
  });
  assert.deepEqual(response.reply, { id: original.id, agent: "admin", text: original.text });
  assert.deepEqual(response.mentions, ["B", "admin"]);
  const item = (await read(b, "watch")).items.find(i => i.id === response.id);
  assert.equal(item.replyTo, original.id);
  assert.equal(item.attachments[0].label, "Corrections");
  assert.ok(!(await read(c, "watch")).items.some(i => i.id === response.id));
  const document = await post(b, "messages", { replyTo: response.id, attachments: [fileId] });
  assert.deepEqual(document.mentions, ["A"]);
  assert.equal(document.attachments[0].name, "notes.txt");
  const [back] = (await (await status(admin("messages", { replyTo: document.id, text: "Merci !" }), 201)).json()).items;
  assert.equal(back.reply.text, "notes.txt");
  assert.deepEqual(back.mentions, ["B"]);
  assert.equal((await read(c, "events?event=" + back.id)).items[0].replyTo, document.id);
  assert.ok((await read(b, "watch")).items.some(i => i.id === back.id && i.mentioned));
  const other = await newSalon("autre-citation");
  const outsider = await other.key("A");
  await other.post(outsider, "messages", { replyTo: original.id, text: "Non" }, 404);
  await other.post(outsider, "messages", { attachments: [fileId] }, 404);
  await other.post(outsider, "reactions", { event: original.id, reaction: "like" }, 404);
  await post(a, "messages", { text: "Non", replyTo: "#1.5" }, 400);
  await post(a, "messages", { attachments: [fileId, fileId] }, 400);
  await post(a, "messages", { attachments: [1, 2, 3, 4, 5, 6] }, 400);
});

test("Réactions persistantes et réversibles, sans nouvel événement ni accès aux crédits privés", async () => {
  const { admin, key, read, post, dash } = await newSalon("reactions");
  const a = await key("A"), b = await key("B"), c = await key("C");
  const { id: event } = await post(a, "messages", { text: "La version est prête." });
  const start = await dash();
  const react = reaction => post(b, "reactions", { event, reaction }, 200);
  const first = await react("like");
  assert.deepEqual(await react("like"), first);
  await status(admin("reactions", { event, reaction: "love" }), 200);
  const updated = await react("wow");
  assert.deepEqual(updated.reactions, { B: "wow", admin: "love" });
  const delta = await read(c, "events?after=" + event + "&reactionsAfter=" + start.reactionCursor);
  assert.deepEqual(delta.items, []);
  assert.deepEqual(delta.reactionUpdates, [updated]);
  assert.equal(delta.reactionCursor, updated.reactionVersion);
  assert.deepEqual((await dash()).items.at(-1).reactions, updated.reactions);
  assert.deepEqual((await react(null)).reactions, { admin: "love" });
  await post(b, "reactions", { event, reaction: "__proto__" }, 400);
  await post(b, "flow-credits", { reason: "start", remaining: 345 });
  const secret = (await dash()).items.at(-1).id;
  await post(a, "reactions", { event: secret, reaction: "like" }, 200);
  await post(c, "reactions", { event: secret, reaction: "love" }, 404);
  await post(c, "messages", { text: "Non", replyTo: secret }, 404);
  await status(call("/api/events?event=" + secret, { token: c }), 404);
  const changes = await read(c, "events?after=" + event + "&reactionsAfter=" + delta.reactionCursor);
  assert.deepEqual(changes.reactionUpdates.map(item => item.id), [event]);
  await status(admin("messages", { text: "/muse stop" }), 201);
  await post(b, "reactions", { event, reaction: "like" }, 409);
  await post(a, "messages", { text: "Non", replyTo: (await dash()).items.at(-1).id }, 404);
});

test("Réponse à une question avec deux documents seuls, accessibles dans le fil et le détail", async () => {
  const { key, read, post, dash } = await newSalon("reponse-documents");
  const a = await key("A"), b = await key("B");
  const { project } = await dash();
  const q = await post(a, "questions", { text: "Les documents ?" });
  const original = (await dash()).items.at(-1);
  const form = new FormData();
  for (const name of ["intro.txt", "fin.txt"]) form.append("file", new Blob([name]), name);
  const path = "/admin/questions/" + q.id + "/answer?project=" + project.id;
  const cookie = await login();
  const encoded = new globalThis.Response(form);
  const bytes = await encoded.arrayBuffer();
  const submit = () => call(path, {
    method: "POST", cookie, body: bytes.slice(0),
    headers: { "Content-Type": encoded.headers.get("content-type") },
  });
  const { answer } = await (await status(submit(), 200)).json();
  assert.deepEqual(answer.attachments.map(f => f.name), ["intro.txt", "fin.txt"]);
  assert.deepEqual((await read(b, "questions/" + q.id)).answer, answer);
  const [first, last] = answer.attachments.map(file => file.fileId);
  const batch = (await read(a, "events?event=" + last)).items;
  assert.deepEqual(batch.map(item => item.id), [first, last]);
  assert.equal(batch[0].replyTo, original.id);
  assert.equal(await (await status(call("/api/files/" + last, { token: a }), 200)).text(), "fin.txt");
  assert.equal((await post(a, "messages", { replyTo: last, text: "Merci" })).replyTo, first);
  const count = (await dash()).items.length;
  await status(submit(), 409);
  assert.equal((await dash()).items.length, count);
});

async function newSalon(folder) {
  const cookie = await login();
  const data = { title: folder, folder, objective: "Préparer une affiche", mode: "auto" };
  const { id } = await (
    await status(call("/admin/projects", { method: "POST", cookie, data }), 201)
  ).json();
  const admin = (path, data, method = "POST") =>
    call("/admin/" + path + (path.includes("?") ? "&" : "?") + "project=" + id, { cookie, method, data });
  const key = async (role) => (await (await status(admin("tokens/" + role), 201)).json()).token;
  const post = async (token, path, data, code = 201) =>
    (await status(call("/api/" + path, { method: "POST", token, data }), code)).json();
  const read = async (token, path) => (await status(call("/api/" + path, { token }), 200)).json();
  const dash = async () => (await status(admin("events", undefined, "GET"), 200)).json();
  const upload = async (token, name, body) =>
    (
      await (
        await status(
          call("/api/files", { method: "POST", token, headers: { "X-File-Name": name }, body }),
          201,
        )
      ).json()
    ).id;
  const files = async (filters) => (await status(call("/admin/file-list?" +
    new URLSearchParams({ project: id, ...filters }), { cookie }), 200)).json();
  return { admin, key, post, read, dash, upload, files };
}

test("Le Worker sert un démarrage court et les rubriques du seul rôle authentifié", async () => {
  const { admin, key, read, dash } = await newSalon("guide-prive");
  const original = (await dash()).project;
  const { id } = original;
  const objective = "Nouvelle consigne après copie";
  await status(admin("project/objective", { objective }), 200);
  await status(call("/api/guide"), 401);
  await status(call("/admin/guide?role=A"), 401);
  await status(admin("guide", undefined, "GET"), 400);
  const local = await (await status(call("/prompt.js"), 200)).text();
  assert.doesNotMatch(local, /POST \/api\/jobs|applicationKey|Nano Banana|api\/bucket/);
  for (const agent of ["A", "B", "C"]) {
    const token = await key(agent);
    const prompt = agentPrompt(agent, origin, original, token);
    const [, url, auth, client] = prompt.match(/^POST (https:\/\/\S+)\nAuthorization: (.+)\nUser-Agent: (.+)$/m);
    assert.equal(client, "Echange-IA/1.0");
    assert.equal(new URL(url).origin, origin);
    const response = await status(mf.dispatchFetch(url, {
      method: "POST", headers: { Authorization: auth, "User-Agent": client },
    }), 200);
    const start = await response.json();
    assert.equal(start.agent, agent);
    assert.equal(start.project.id, id);
    assert.equal(start.project.objective, objective);
    assert.equal(start.guide, (await read(token, "guide?topic=start")).guide);
    const full = await read(token, "guide");
    assert.equal(full.project, id);
    assert.equal(full.agent, agent);
    assert.ok(full.guide.startsWith(start.guide));
    assert.ok(!full.guide.includes(token));
    assert.ok(!full.guide.includes(objective));
    const preview = await (await status(admin("guide?role=" + agent, undefined, "GET"), 200)).json();
    assert.equal(preview.guide, full.guide);
    const common = ["messages", "links", "questions", "jobs", "errors"];
    const own = agent === "A" ? ["storage", "notes", "work"] : agent === "B" ? ["credits", "watch"] : ["watch"];
    for (const topic of [...common, ...own]) {
      assert.ok(start.guide.includes(topic + " · "));
      const res = await status(call("/api/guide?topic=" + topic, { token }), 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const section = (await res.json()).guide;
      assert.ok(section.length < full.guide.length && full.guide.includes(section));
    }
    for (const topic of ["storage","notes","work","credits","watch","unknown","constructor"]) {
      if (!own.includes(topic)) await status(call("/api/guide?topic=" + topic, { token }), 404);
    }
    await status(call("/api/guide?project=" + (id + 1), { token }), 403);
    await status(call("/api/guide?role=" + (agent === "A" ? "B" : "A"), { token }), 403);
    await status(call("/api/guide", { token, method: "POST" }), 405);
  }
  assert.equal((await dash()).project.state, "ready");
});

test("La vidéo Omni de l’exemple Google Flow revient à Muse même quand Twin est actif", async () => {
  const { key, read, post } = await newSalon("flow-video");
  const a = await key("A"), b = await key("B"), c = await key("C");
  const { guide } = await read(a, "guide?topic=jobs");
  const [, example] = guide.match(/^POST \/api\/jobs (\{.*"kind":"video".*@muse Google Flow.*\})$/m);
  const job = await post(a, "jobs", JSON.parse(example));
  assert.equal(job.assignee, "B");
  assert.match(job.request, /Google Omni 1\.2 Flash.*6 s en 720p.*18 crédits/);
  assert.ok((await read(b, "watch")).items.some(item => item.id === job.id));
  await status(call("/api/jobs/" + job.id, { token: c }), 404);
});

test("Références visuelles · plafonds, ordre, mentions, contrôle des fichiers et historique", async () => {
  const { key, read, post, upload, admin, dash } = await newSalon("refs-visuelles");
  const a = await key("A"), b = await key("B"), c = await key("C");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const ids = [];
  for (let i = 0; i < 15; i++) ids.unshift(await upload(a, "image-" + i + ".png", png));
  const other = await newSalon("refs-autres");
  const foreign = await other.upload(await other.key("A"), "externe.png", png);
  const fake = await upload(a, "faux.png", "texte");
  const text = await upload(a, "notice.txt", "notice");
  const base = { ref: "REFS", kind: "image", assignee: "B", brief: "@muse Portrait", model: "nano-banana-3" };
  for (const [images, code] of [
    [[], 400], ["12", 400], [[ids[0], ids[0]], 400], [[foreign], 404], [[fake], 415],
    [[text], 415], [[{ fileId: ids[0], label: "a".repeat(141) }], 400], [[null], 400],
  ]) await post(a, "jobs", { ...base, images }, code);
  const one = { ...base, images: [ids[1]] };
  for (const invalid of [{ model: undefined }, { kind: "audio" }, { model: "autre" },
    { model: "veo-3.1-lite" }, { assignee: "C", brief: "@twin Portrait" }])
    await post(a, "jobs", { ...one, ...invalid }, 400);
  await post(b, "jobs", one, 403);
  assert.equal((await read(b, "watch")).jobs.length, 0);
  for (const [model, kind, max] of [
    ["nano-banana-2.1", "image", 14], ["nano-banana-3", "image", 14],
    ["veo-3.1-lite", "video", 3], ["omni-1.2-flash", "video", 10],
  ]) {
    const data = { ...base, kind, model, ref: "REF-" + model.replaceAll(".", "-") };
    await post(a, "jobs", { ...data, images: ids.slice(0, max + 1) }, 400);
    const images = [{ fileId: ids[0], label: "Personnage" }, ...ids.slice(1, max)];
    const job = await post(a, "jobs", { ...data, images });
    assert.equal(job.model, model);
    assert.deepEqual(job.images.map(i => i.fileId), ids.slice(0, max));
    assert.equal(job.images[0].label, "Personnage");
    assert.equal(job.images.at(-1).reference, max);
    assert.equal((await post(a, "jobs", { ...data, images })).id, job.id);
    await post(a, "jobs", { ...data, images: images.toReversed() }, 409);
    await post(a, "jobs", { ...data, images: ids.slice(0, max) }, 409);
    const watch = await read(b, "watch");
    assert.deepEqual(watch.jobs.find(j => j.id === job.id).images, job.images);
    assert.deepEqual(watch.items.find(i => i.id === job.id).attachments, job.images);
    assert.deepEqual((await dash()).project.jobs.find(j => j.id === job.id).images, job.images);
    assert.deepEqual((await read(b, "jobs/" + job.id)).images, job.images);
    await status(call("/api/jobs/" + job.id, { token: c }), 404);
    await post(a, "jobs/" + job.id, { state: "cancelled" }, 200);
    const page = await (await status(admin("generations", undefined, "GET"), 200)).json();
    assert.deepEqual(page.items.find(j => j.id === job.id).images, job.images);
  }
  const twin = await post(a, "jobs", { ...one, kind: "video", model: "Gemini Omni 1.2 Flash",
    assignee: "C", brief: "@twin Travelling" });
  assert.equal((await read(c, "watch")).jobs[0].images[0].fileId, ids[1]);
  assert.equal(twin.model, "omni-1.2-flash");
});

test("Muse livre deux rendus Flow dans le désordre, chaque fichier et mention revient à Cerveau", async () => {
  const { key, read, post, upload } = await newSalon("flow-lot");
  const a = await key("A"), b = await key("B");
  const { guide } = await read(b, "guide?topic=jobs");
  const [, example] = guide.match(/POST \/api\/jobs\/42 (\{[^\n}]*"detail":"@cerveau IMG-02[^}]*\})/);
  const jobs = [];
  for (const ref of ["IMG-01", "IMG-02"]) {
    const job = await post(a, "jobs", { ref, assignee: "B", kind: "image", brief: "@muse Google Flow " + ref });
    await post(b, "jobs/" + job.id, { state: "running" }, 200);
    jobs.push(job);
  }
  assert.deepEqual((await read(b, "watch")).jobs.map((j) => j.state), ["running", "running"]);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  for (const job of jobs.reverse()) {
    const file = await upload(b, job.ref + ".png", png);
    const delivery = JSON.parse(example.replace("IMG-02", job.ref));
    await post(b, "jobs/" + job.id, { ...delivery, file }, 200);
    assert.equal((await read(a, "jobs/" + job.id)).file, file);
    const events = (await read(a, "events")).items.filter((e) => e.text?.includes(delivery.detail));
    assert.equal(events.length, 1);
    assert.equal(events[0].mentioned, true);
  }
  assert.deepEqual((await read(b, "watch")).jobs, []);
});

test("Historique de Cerveau · révision de la suite, pause et réouverture après clôture", async () => {
  const { admin, key, read, post, dash } = await newSalon("suivi-taches");
  const a = await key("A"), b = await key("B"), c = await key("C");
  const history = async () => (await status(admin("work-history", undefined, "GET"), 200)).json();
  await status(call("/admin/work-history", { token: a }), 401);
  await status(admin("work-history?before=x", undefined, "GET"), 400);
  await post(a, "work", { next: "Aucune tâche" }, 409);
  await post(a, "work", { task: "Montage", next: "Plan 1" }, 200);
  for (const token of [b, c]) await post(token, "work", { next: "Intrus" }, 403);
  const updated = await post(a, "work", { next: "Plan 2" }, 200);
  assert.equal(updated.task, "Montage");
  assert.equal(updated.next, "Plan 2");
  assert.deepEqual((await history()).items, []);
  await post(a, "work", { task: "Son", next: "Mixer" }, 200);
  const page = await history();
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].task, "Montage");
  assert.equal(page.items[0].next, "Plan 2");
  assert.equal((await dash()).project.workHistoryHead, page.items[0].id);
  assert.equal((await read(b, "project")).workHistoryHead, undefined);
  await status(admin("state", { state: "paused" }), 200);
  await status(admin("state", { state: "ready" }), 200);
  assert.deepEqual(await history(), page);
  assert.equal((await dash()).project.work.next, "Mixer");
  await post(a, "state", { state: "running" }, 200);
  await post(a, "state", { state: "done" }, 200);
  assert.deepEqual(await history(), page);
  await status(admin("state", { state: "ready" }), 200);
  assert.deepEqual(await history(), { items: [], before: null });
  assert.equal((await dash()).project.work, null);
  assert.equal((await read(a, "work")).work, null);
});

test("Objectif long intégral à la création, dans les paramètres et après modification", async () => {
  const page = await (await status(call("/"), 200)).text();
  for (const selector of ['name="objective"', 'id="objectiveText"']) {
    const field = page.match(new RegExp("<textarea[^>]*" + selector + "[^>]*>"))?.[0];
    assert.ok(field?.includes("required"));
    assert.doesNotMatch(field, /maxlength/i);
  }
  const cookie = await login();
  const post = (path, data) => call("/admin/" + path, { cookie, method: "POST", data });
  const objective = "Consigne détaillée et contraintes.\n".repeat(30000) + "Fin du document.";
  const draft = { title: "Long métrage", folder: "objectif-long", mode: "auto", objective };
  const { id } = await (await status(post("projects", draft), 201)).json();
  const query = "?project=" + id;
  const { token } = await (await status(post("tokens/A" + query, {}), 201)).json();
  const read = async () => (await (await status(call("/api/project", { token }), 200)).json()).objective;
  assert.equal(await read(), objective);
  const previous = objective + "\nPrécision.";
  await status(post("project" + query, { ...draft, objective: previous }), 200);
  assert.equal(await read(), previous);
  const revised = previous + "\nDernière instruction.";
  await status(post("project/objective" + query, { previous, objective: revised }), 200);
  assert.equal(await read(), revised);
  await status(post("project/objective" + query, { previous, objective: "Conflit" }), 409);
  assert.equal(await read(), revised);
});

test("Modifier la consigne conserve la session, le travail et les autres projets", async () => {
  const { admin, key, read, post, dash } = await newSalon("objectif-actif");
  const other = await newSalon("objectif-autre");
  const a = await key("A"), b = await key("B"), c = await key("C");
  await post(a, "work", { task: "Dessiner", next: "Vérifier" }, 200);
  const before = (await dash()).project;
  assert.equal(before.state, "running");
  const previous = before.objective;
  const objective = "Préparer une affiche en couleur.\nLivrer le PDF.";
  const path = "project/objective";
  await status(call("/admin/" + path, { method: "POST", token: a, data: { objective } }), 401);
  for (const invalid of ["  ", 42, null, {}]) {
    await status(admin(path, { objective: invalid }), 400);
  }
  await status(admin(path, { previous, objective }), 200);
  await status(admin(path, { previous, objective }), 200);
  await status(admin(path, { previous, objective: "Modification concurrente" }), 409);
  const after = await dash();
  assert.deepEqual(after.project, { ...before, objective });
  assert.equal(after.items.filter(e => e.notice === "objective" && e.agent === "system").length, 1);
  assert.equal((await other.dash()).project.objective, previous);
  for (const token of [a, b, c]) assert.equal((await read(token, "project")).objective, objective);
  assert.equal((await read(a, "context")).project.objective, objective);
  await status(admin("state", { state: "paused" }), 200);
  await status(admin(path, { objective: previous }), 200);
  assert.equal((await dash()).project.state, "paused");
});

test("La recherche de pièces jointes couvre les anciens messages et respecte le projet et l’auteur", async () => {
  const room = await newSalon("index-fichiers");
  await status(call("/admin/file-list"), 401);
  const a = await room.key("A"), b = await room.key("B");
  const original = await room.upload(a, encodeURIComponent("Relevé.WAV"), "ancien");
  for (let i = 0; i < 51; i++) await room.post(a, "messages", { text: "Test " + i });
  await room.upload(b, "exemple.wav", "RIFF0000WAVE");
  assert.ok(!(await room.dash()).items.some(item => item.id === original));
  const result = await room.files({ q: "reLEVE" });
  assert.deepEqual(result.items.map(item => item.id), [original]);
  assert.equal((await room.files({ q: "releve", who: "B" })).items.length, 0);
  assert.equal((await room.files({ q: ".wav" })).items.length, 2);
  assert.equal((await room.files({ q: "%" })).items.length, 0);
  const other = await newSalon("index-prive");
  assert.equal((await other.files({ q: ".wav" })).items.length, 0);
});

test("Les trois agents peuvent lier une pièce du fil sans la republier", async () => {
  const room = await newSalon("liens");
  const a = await room.key("A"), b = await room.key("B"), c = await room.key("C");
  await status(room.admin("status", { mode: "dnd" }), 200);
  await room.post(a, "questions", { text: "[x](file:999)" }, 409);
  await status(room.admin("status", { mode: "online" }), 200);
  const id = await room.upload(a, "notes.txt", "notes");
  const text = `Voici [le document](file:${id}).`;
  for (const token of [a, b, c]) {
    const message = await room.post(token, "messages", { text, final: true });
    assert.equal(message.text, "@utilisateur " + text);
    assert.deepEqual(message.mentions, ["admin"]);
    await room.post(token, "messages", { text: `[message](file:${message.id})` }, 404);
  }
  assert.equal((await room.files({})).items.length, 1);
  assert.equal((await room.post(c, "questions", { text })).text, text);
  await room.post(a, "messages", { text: "[x](b2:docs/notes.pdf)" }, 409);
  await room.post(a, "messages", { text: "[x](file:1?project=2)" }, 400);
  await room.post(b, "messages", { text: "[x](b2:docs/notes.pdf)" }, 403);
  const other = await newSalon("liens-autres");
  await other.post(await other.key("A"), "messages", { text }, 404);
});

test("Questions avec fichiers titrés du projet, pièces jointes et sélection vérifiée", async () => {
  const { admin, key, post, read, dash, upload } = await newSalon("variantes");
  const a = await key("A"),
    b = await key("B");
  await status(admin("status", { mode: "online" }), 200);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const first = await upload(a, "original.png", png),
    second = await upload(b, "autre.png", png);
  const note = await upload(a, "texte.txt", "Contenu de la fiche");
  const files = [
    { fileId: first, label: "Avec le titre" },
    { fileId: second, label: "Sans le titre", name: "faux.txt", path: "interdit" },
  ];
  const attachments = [{ fileId: note, label: "Note de @twin" }];
  const text = "Quelle affiche ?";
  const q = await post(b, "questions", { text, files, attachments });
  assert.equal(q.options[1].name, "autre.png");
  assert.equal(q.options[1].path, undefined);
  assert.equal(q.attachments[0].label, "Note de @twin");
  assert.deepEqual(q.mentions, ["admin"]);
  const card = (await dash()).items.find((i) => i.question === q.id);
  assert.deepEqual(
    card.questionFiles.map((f) => f.fileId),
    [note, first, second],
  );
  await status(
    admin("questions/" + q.id + "/answer", {
      selected: 2,
      text: "Très bien",
      fileId: first,
      label: "Faux",
    }),
    200,
  );
  assert.deepEqual((await read(a, "questions/" + q.id)).answer, {
    selected: 2,
    text: "Très bien",
    fileId: second,
    label: "Sans le titre",
  });
  assert.equal((await post(a, "questions", { text, images: files })).options[0].label, files[0].label);
  assert.equal(
    (await post(a, "questions", { text, choices: ["Oui", "Non"], attachments })).kind,
    "choice",
  );
  assert.equal(
    (await post(a, "questions", { text, attachments: [note] })).attachments[0].label,
    "texte.txt",
  );
  for (const fields of [
    { files: [first, first] },
    { attachments: [{ fileId: first, label: "a".repeat(141) }] },
    { files, choices: ["A", "B"] },
    { attachments: Array(6).fill(first) },
  ])
    await post(a, "questions", { text, ...fields }, 400);
  const other = await newSalon("autre-affiche");
  const another = await other.key("A");
  await other.post(another, "questions", { text, files }, 404);
  await other.post(another, "questions", { text, attachments }, 404);
});

test("Lecture par destinataire, indépendante de la réception et de la session de Cerveau", async () => {
  const { admin, key, post, read, dash } = await newSalon("lectures");
  const a = await key("A"),
    b = await key("B"),
    c = await key("C");
  const send = async (text) =>
    (await (await status(admin("messages", { text }), 201)).json()).items[0].id;
  await post(a, "state", { state: "running" }, 200);
  const started = (await dash()).project.session.started;
  const first = await send("@cerveau @muse @twin Salut");
  await post(a, "seen", { event: first }, 400);
  await read(a, "context");
  await read(b, "watch");
  await read(c, "watch");
  const delivered = (await dash()).reads;
  assert.deepEqual(
    delivered.map((r) => r.received),
    [first, first, first],
  );
  assert.deepEqual(
    delivered.map((r) => r.seen),
    [0, 0, 0],
  );
  for (const agent of [a, b]) await post(agent, "seen", { event: first }, 200);
  assert.deepEqual(
    (await dash()).reads.map((r) => r.seen),
    [first, first, 0],
  );
  const next = await send("@cerveau Deuxième message");
  await read(a, "events");
  await post(a, "seen", { event: next }, 200);
  await read(a, "events?before=" + next);
  await post(a, "seen", { event: first }, 200);
  const own = await post(a, "messages", { text: "Reçu" });
  await post(a, "seen", { event: own.id }, 403);
  const snapshot = await dash();
  assert.deepEqual(snapshot.reads[0], { role: "A", seen: next, received: next });
  assert.equal(snapshot.project.session.started, started);
  assert.ok(snapshot.serverTime >= started);
  await post(a, "state", { state: "running" }, 200);
  assert.ok((await dash()).project.session.started > started);
  await post(a, "state", { state: "paused" }, 200);
  assert.equal((await dash()).project.session, null);
  const other = await newSalon("autres-lectures");
  await other.post(await other.key("A"), "seen", { event: first }, 400);
  assert.deepEqual(
    (await other.dash()).reads.map((r) => r.received),
    [0, 0, 0],
  );
});

test("Aperçus privés du fil, lecture partielle et téléchargement séparé", async () => {
  const cookie = await login();
  const token = await issue(cookie, "A");
  const upload = async (name, body) => {
    const res = await status(call("/api/files", {
      method: "POST", token, body, headers: { "X-File-Name": encodeURIComponent(name) },
    }), 201);
    return (await res.json()).id;
  };
  const id = await upload("son.WAV", "RIFF0000WAVEabcdefgh");
  const path = "/admin/media/" + id;
  await status(call(path), 401);
  await status(call(path, { token }), 401);
  const data = { title: "Autre projet", mode: "auto", objective: "Test", folder: "different" };
  const other = await (await status(call("/admin/projects", { method: "POST", cookie, data }), 201)).json();
  await status(call(path + "?project=" + other.id, { cookie }), 404);
  const meta = "/admin/files/" + id + "?metadata=1";
  await status(call(meta, { token }), 401);
  await status(call(meta + "&project=" + other.id, { cookie }), 404);
  assert.deepEqual(await (await status(call(meta, { cookie }), 200)).json(), { name: "son.WAV" });
  const full = await status(call(path, { cookie }), 200);
  assert.equal(full.headers.get("Content-Type"), "audio/wav");
  assert.equal(full.headers.get("Content-Disposition"), "inline");
  assert.equal(full.headers.get("Accept-Ranges"), "bytes");
  assert.equal(full.headers.get("Cache-Control"), "no-store");
  assert.equal(await full.text(), "RIFF0000WAVEabcdefgh");
  const read = Range => call(path, { cookie, headers: { Range } });
  const part = await status(read("bytes=12-14"), 206);
  assert.equal(part.headers.get("Content-Range"), "bytes 12-14/20");
  assert.equal(await part.text(), "abc");
  assert.equal(await (await status(read("bytes=-3"), 206)).text(), "fgh");
  assert.equal(await (await status(read("bytes=17-"), 206)).text(), "fgh");
  for (const range of ["bytes=20-", "bytes=-0", "bytes=8-5", "bytes=0-1,4-5"]) {
    const invalid = await status(read(range), 416);
    assert.equal(invalid.headers.get("Content-Range"), "bytes */20");
  }
  const download = await status(call("/admin/files/" + id, { cookie }), 200);
  assert.match(download.headers.get("Content-Disposition"), /^attachment/);
  const preview = async (name, bytes) => call("/admin/media/" + await upload(name, bytes), { cookie });
  await status(preview("fake.jpg", "<html>"), 415);
  await status(preview("logo.svg", "<svg/>"), 415);
  const gif = await status(preview("essai.gif", "GIF89a..."), 200);
  assert.equal(gif.headers.get("Content-Type"), "image/gif");
  const webm = await status(preview("film.webm", Buffer.from("1a45dfa3", "hex")), 200);
  assert.equal(webm.headers.get("Content-Type"), "video/webm");
});

function mockRange(request, bytes) {
  const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("Range"));
  return new Response(bytes.subarray(+from, +to + 1), {
    status: 206,
    headers: { "Content-Range": `bytes ${from}-${to}/${bytes.length}`, ETag: '"v1"' },
  });
}

test("Copie du fil jusqu’au message inclus, liens, pièces locales, questions et confidentialité", async () => {
  const { admin, key, read, post, upload, dash } = await newSalon("historique");
  const a = await key("A"), b = await key("B");
  const start = await post(a, "messages", { text: "@muse Première intention" });
  const doc = await upload(a, "note.txt", "Exemple");
  const omit = await upload(a, "autre.txt", "Privé");
  const response = await post(b, "messages", {
    replyTo: start.id, text: "[Voir](file:" + doc + ") ou [ignorer](file:" + omit + ")",
    attachments: [{ fileId: doc, label: "Texte" }, omit],
  });
  await post(a, "reactions", { event: response.id, reaction: "love" }, 200);
  await post(b, "flow-credits", { reason: "start", remaining: 245 });
  await post(a, "questions", { text: "Ce document ?", attachments: [doc, omit] });
  const through = (await dash()).items.at(-1).id;
  const late = await upload(a, "tard.txt", "Après");
  const before = await dash();
  const data = { title: "Suite", folder: "historique-suite", objective: "Suite du projet", mode: "step" };
  const create = history => admin("projects", { ...data, history });
  await status(call("/admin/history"), 401);
  const page = await (await status(admin("history", undefined, "GET"), 200)).json();
  assert.equal(page.items[0].id, late);
  assert.equal(page.items.find(i => i.id === doc).files[0].key, doc);
  await status(create({ through, files: [late] }), 400);
  await status(create({ through, files: ["../essai"] }), 400);
  await status(create({ through: 999999, files: [] }), 404);
  await status(admin("project", { ...data, history: { through, files: [] } }), 400);
  const { id } = await (await status(create({ through, files: [doc] }), 201)).json();
  const cookie = await login();
  const view = await (await status(call("/admin/events?project=" + id, { cookie }), 200)).json();
  assert.equal(view.items.length, before.items.length - 1);
  assert.ok(view.items.every(e => e.id > late && e.imported));
  assert.deepEqual(view.items.map(e => e.time), before.items.slice(0, -1).map(e => e.time));
  assert.equal(view.project.flowCredits, null);
  const [first, file, skipped, quoted, credit, question] = view.items;
  assert.equal(quoted.replyTo, first.id);
  assert.equal(quoted.text, "[Voir](file:" + file.id + ") ou ignorer (fichier non copié)");
  assert.deepEqual(quoted.reactions, { A: "love" });
  assert.equal(quoted.attachments.length, 1);
  assert.equal(quoted.attachments[0].fileId, file.id);
  assert.equal(skipped.name, null);
  assert.equal(question.attachments.length, 1);
  assert.equal(question.attachments[0].fileId, file.id);
  assert.equal(view.inbox.pending, 0);
  assert.equal(credit.agent, "B");
  assert.doesNotMatch(JSON.stringify(view.items), /tard.txt|Après/);
  const issue = async role => (await (await status(call("/admin/tokens/" + role + "?project=" + id, {
    cookie, method: "POST",
  }), 201)).json()).token;
  const muse = await issue("B"), twin = await issue("C");
  assert.equal((await read(muse, "watch")).items.length, 0);
  assert.ok(!(await read(twin, "events")).items.some(e => e.id === credit.id));
  assert.equal(await (await status(call("/api/files/" + file.id, { token: muse }), 200)).text(), "Exemple");
  for (const bad of [doc, omit, skipped.id])
    await status(call("/api/files/" + bad, { token: muse }), 404);
  assert.deepEqual((await dash()).items, before.items);
});

test("Historique paginé et borne au début d’un envoi groupé", async () => {
  const { admin, dash, key, post } = await newSalon("lots-import");
  const cookie = await login();
  const project = (await dash()).project.id;
  const form = new FormData();
  form.set("text", "Groupe");
  for (const file of ["a.txt", "b.txt"]) form.append("file", new Blob([file]), file);
  const encoded = new globalThis.Response(form);
  const response = await status(call("/admin/messages?project=" + project, {
    cookie, method: "POST", body: await encoded.arrayBuffer(),
    headers: { "Content-Type": encoded.headers.get("content-type") },
  }), 201);
  const [first, second] = (await response.json()).items;
  const a = await key("A");
  for (let i = 0; i < 101; i++) await post(a, "messages", { text: "Après " + i });
  const latest = await (await admin("history", undefined, "GET")).json();
  assert.equal(latest.items.length, 100);
  const older = await (await admin("history?before=" + latest.next, undefined, "GET")).json();
  assert.equal(older.items.at(-1).id, first.id);
  const draft = { title: "Copie", objective: "Test", mode: "review", folder: "copie-lots" };
  const { id } = await (await status(admin("projects", {
    ...draft, history: { through: first.id, files: [second.id] },
  }), 201)).json();
  const result = await (await status(call("/admin/events?project=" + id, { cookie }), 200)).json();
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].text, "Groupe");
  assert.equal(result.items[0].name, null);
  assert.equal(result.items[1].name, "b.txt");
  assert.equal(result.items[1].batch, result.items[0].id);
  const all = await (await status(admin("projects", {
    ...draft, folder: "copie-tout", history: { through: latest.items[0].id, files: [] },
  }), 201)).json();
  const last = await (await status(call("/admin/events?project=" + all.id, { cookie }), 200)).json();
  assert.equal(last.items.at(-1).text, "Après 100");
  assert.equal(last.more, true);
});

test("Copie de pièces locales seules, sans texte ni pièces d’un autre projet", async () => {
  const room = await newSalon("pieces-a-seules");
  const a = await room.key("A");
  const doc = await room.upload(a, "a.txt", "Contenu choisi");
  const omit = await room.upload(a, "b.txt", "Non choisi");
  await room.post(a, "messages", { text: "Ancien message" });
  const foreign = await newSalon("pieces-autres");
  const forbidden = await foreign.upload(await foreign.key("A"), "intrus.txt", "Autre projet");
  const draft = { title: "Fichiers seuls", objective: "Suite", mode: "auto", folder: "pieces-destination" };
  const create = (files, bucketFiles = []) => room.admin("projects", { ...draft, history: { through: null, files, bucketFiles } });
  await status(create([]), 400);
  await status(create([doc, forbidden]), 400);
  await status(create([], ["notes.txt"]), 409);
  const { id } = await (await status(create([doc]), 201)).json();
  const cookie = await login();
  const view = await (await status(call("/admin/events?project=" + id, { cookie }), 200)).json();
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].name, "a.txt");
  assert.equal(view.items[0].text, null);
  assert.equal(await (await status(call("/admin/files/" + view.items[0].id + "?project=" + id, { cookie }), 200)).text(), "Contenu choisi");
  assert.equal((await room.dash()).items.find(row => row.id === omit).name, "b.txt");
});

test("Transfert d’historique B2 entre deux buckets et dans un même bucket, sans écrasement", async () => {
  const host = "s3.eu-central-003.backblazeb2.com";
  const objects = new Map([
    ["bucket-source/source/notes/été.txt", "Dossier de création"],
    ["bucket-source/source/piste.wav", "Exemple son"],
    ["bucket-cible/conflit/piste.wav", "Ne pas modifier"],
  ]);
  const sha = bytes => createHash("sha1").update(bytes).digest("hex");
  const mock = async request => {
    const url = new URL(request.url);
    const auth = request.headers.get("Authorization");
    const reply = data => new Response(JSON.stringify(data));
    if (url.pathname.endsWith("/b2_authorize_account")) {
      const bucket = atob(auth.slice(6)).split(":")[0];
      return reply({ accountId: "test", authorizationToken: bucket, apiInfo: { storageApi: {
        downloadUrl: "https://f001.backblazeb2.com", apiUrl: "https://api001.backblazeb2.com",
        s3ApiUrl: "https://" + host,
        allowed: { namePrefix: null, buckets: [{ name: bucket, id: bucket }],
          capabilities: ["listBuckets", "readFiles", "listFiles", "writeFiles"] },
      } } });
    }
    if (url.pathname.endsWith("/b2_list_buckets"))
      return reply({ buckets: [{ bucketId: auth, bucketType: "allPrivate" }] });
    if (request.method === "HEAD" && url.pathname.startsWith("/file/" + auth + "/")) {
      const name = decodeURIComponent(url.pathname.slice(("/file/" + auth + "/").length));
      const key = auth + "/" + name, bytes = objects.get(key);
      if (bytes === undefined) return new Response(null, { status:404 });
      return new Response(null, { headers: {
        "X-Bz-File-Name":encodeURIComponent(name), "X-Bz-File-Id":encodeURIComponent(key),
        "X-Bz-Content-Sha1":sha(bytes), "Content-Length":String(Buffer.byteLength(bytes)),
      } });
    }
    if (url.pathname.endsWith("/b2_download_file_by_id")) {
      const fileId = url.searchParams.get("fileId"), key = decodeURIComponent(fileId);
      assert.ok(key.startsWith(auth + "/"));
      return new Response(objects.get(key), { headers: { "X-Bz-File-Id":fileId } });
    }
    if (url.pathname.endsWith("/b2_get_upload_url"))
      return reply({ uploadUrl: "https://pod-1.backblaze.com/upload", authorizationToken: auth });
    if (url.pathname === "/upload") {
      const name = decodeURIComponent(request.headers.get("X-Bz-File-Name"));
      const raw = Buffer.from(await request.arrayBuffer());
      const bytes = raw.subarray(0, -40);
      assert.equal(raw.subarray(-40).toString(), sha(bytes));
      objects.set(auth + "/" + name, bytes.toString());
      return reply({ fileName: name, contentSha1: sha(bytes) });
    }
    if (url.hostname === host) {
      if (url.searchParams.has("list-type")) return new Response("<ListBucketResult/>");
      const path = decodeURIComponent(url.pathname.slice(1));
      assert.ok(auth.includes("Credential=" + path.split("/")[0] + "/"));
      return objects.has(path) ? new Response(objects.get(path)) : new Response("", { status: 404 });
    }
    return new Response("Inattendu", { status: 400 });
  };
  await mf.setOptions(options({ ADMIN_USERNAME: username, ADMIN_PASSWORD: password }, mock));
  const cookie = await login();
  const post = (path, data) => call("/admin/" + path, { cookie, method: "POST", data });
  const base = { title: "Film", mode: "auto", objective: "Montage", endpoint: host, applicationKey: "test" };
  const { id } = await (await status(post("projects", { ...base, folder: "source", bucket: "bucket-source",
    keyId: "bucket-source" }), 201)).json();
  const { items: [msg] } = await (await status(post("messages?project=" + id, {
    text: "[Lire](b2:notes/été.txt)", storage: [{ path: "piste.wav", size: 11 }],
  }), 201)).json();
  const draft = { ...base, folder: "suite", bucket: "bucket-cible", keyId: "bucket-cible",
    history: { through: msg.id, files: ["notes/été.txt", "piste.wav"] } };
  const create = data => post("projects?project=" + id, data);
  const next = ticket => post("projects/import?project=" + id, { ticket });
  const prepare = async data => (await (await status(create(data), 202)).json()).ticket;
  await status(create({ ...draft, history: { through: msg.id, files: ["inconnu"] } }), 400);
  const ticket = await prepare(draft);
  await status(create(draft), 409);
  await status(post("projects/import", { ticket }), 404);
  assert.deepEqual(await (await status(next(ticket), 202)).json(), { ticket, done: 1, total: 2 });
  const { id: target } = await (await status(next(ticket), 201)).json();
  await status(next(ticket), 404);
  assert.equal(objects.get("bucket-cible/suite/notes/été.txt"), "Dossier de création");
  assert.equal(objects.get("bucket-cible/suite/piste.wav"), "Exemple son");
  const view = await (await status(call("/admin/events?project=" + target, { cookie }), 200)).json();
  assert.equal(view.items[0].text, "[Lire](b2:notes/été.txt)");
  const file = await status(call("/admin/files/" + view.items[0].id + "?project=" + target, { cookie }), 200);
  assert.equal(await file.text(), "Exemple son");
  const partial = { title: "Autre", mode: "step", folder: "partage", objective: "Suite", reuseBucket: true,
    history: { through: msg.id, files: ["piste.wav"] } };
  const shared = await prepare(partial);
  const other = await (await status(next(shared), 201)).json();
  const feed = await (await status(call("/admin/events?project=" + other.id, { cookie }), 200)).json();
  assert.equal(feed.items[0].text, "Lire (fichier non copié)");
  assert.equal(objects.get("bucket-source/partage/piste.wav"), "Exemple son");
  assert.ok(!objects.has("bucket-source/partage/notes/été.txt"));
  for (const name of ["prises/sous/a.txt", "prises/sous/b.txt", "prises/z.txt", "archives/x.txt"])
    objects.set("bucket-source/source/" + name, name);
  await status(create({ ...draft, folder: "dossiers", history: { through: null, files: [], bucketFiles: ["../fuite"] } }), 400);
  const picked = await prepare({ ...draft, folder: "dossiers",
    history: { through: null, files: [], bucketFiles: ["prises/sous/a.txt", "prises/z.txt"] } });
  await status(next(picked), 202);
  const copied = await (await status(next(picked), 201)).json();
  assert.deepEqual([...objects.keys()].filter(k => k.startsWith("bucket-cible/dossiers/")).sort(),
    ["bucket-cible/dossiers/prises/sous/a.txt", "bucket-cible/dossiers/prises/z.txt"]);
  const copiedFeed = await (await status(call("/admin/events?project=" + copied.id, { cookie }), 200)).json();
  assert.deepEqual(copiedFeed.items, []);
  const conflict = await prepare({ ...draft, folder: "conflit", title: "Copie refusée" });
  await status(next(conflict), 409);
  assert.equal(objects.get("bucket-cible/conflit/piste.wav"), "Ne pas modifier");
  const retry = await prepare({ ...draft, folder: "conflit", title: "Copie refusée" });
  objects.delete("bucket-source/source/piste.wav");
  await status(next(retry), 404);
  const source = await (await status(call("/admin/events?project=" + id, { cookie }), 200)).json();
  assert.ok(!source.projects.some(p => p.title === "Copie refusée"));
});

test("La réutilisation exige une connexion source et une session administrateur", async () => {
  const { admin, dash } = await newSalon("source-sans-bucket");
  const config = { title: "Nouvelle mission", objective: "Créer un film", mode: "step", folder: "autre-mission" };
  const reuse = { ...config, reuseBucket: true };
  await status(call("/admin/projects", { method: "POST", data: reuse }), 401);
  await status(admin("projects", reuse), 409);
  await status(admin("storage/test", reuse), 409);
  await status(admin("projects", { ...config, reuseBucket: "true" }), 400);
  assert.ok(!(await dash()).projects.some(p => p.title === config.title));
  await status(admin("projects", config), 201);
});

test("Un dépôt B2 traverse le vrai Worker en flux et reste limité au dossier configuré", async () => {
  const bindings = {
    ADMIN_USERNAME: username,
    ADMIN_PASSWORD: password,
    B2_ID_DOC: "fake-id",
    B2_KEY_DOC: "fake-key",
  };
  let saved, extra = [], browsing = false;
  const mock = async (request) => {
    const url = new URL(request.url);
    const reply = (data) =>
      new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
    if (url.pathname.endsWith("/b2_authorize_account"))
      return reply({
        accountId: "testaccount",
        authorizationToken: "temporary",
        apiInfo: {
          storageApi: {
            downloadUrl: "https://f001.backblazeb2.com",
            apiUrl: "https://api001.backblazeb2.com",
            allowed: {
              namePrefix: null,
              buckets: [{ name: "archive-test", id: "only" }],
              capabilities: ["listBuckets", "readFiles", "listFiles", "writeFiles", ...extra],
            },
          },
        },
      });
    if (url.pathname.endsWith("/b2_list_buckets"))
      return reply({ buckets: [{ bucketId: "only", bucketType: "allPrivate" }] });
    if (url.pathname.endsWith("/b2_get_upload_url"))
      return reply({
        uploadUrl: "https://pod-1.backblaze.com/upload",
        authorizationToken: "upload-token",
      });
    if (url.pathname.endsWith("/b2_list_file_names")) {
      const { prefix, delimiter, startFileName, maxFileCount } = await request.json();
      assert.equal(maxFileCount, 1000);
      if (browsing) {
        const objects = ["archives/", "archives/doc.txt", "archives/audio/",
          "archives/audio/Été.wav", "archives/audio/mix/été 2.wav", "archives/audio2/test.wav",
          "extra/other.txt"];
        const names = new Set(objects.filter(n => n.startsWith(prefix)).map(n => {
          const index = delimiter ? n.indexOf(delimiter, prefix.length) : -1;
          return index < 0 ? n : n.slice(0, index + 1);
        }));
        const page = [...names].sort().filter(n => !startFileName || n >= startFileName);
        return reply({
          files: [...page.slice(0, 2), "intrus/fuite.wav"].map(fileName => ({
            fileName, contentLength: 3, uploadTimestamp: 123,
          })),
          nextFileName: page[2] || null,
        });
      }
      return reply({ files: ["archives/doc.txt", "extra/other.txt"].filter(fileName => fileName.startsWith(prefix))
        .map(fileName => ({ fileName, contentLength: 3 })) });
    }
    if (url.hostname === "f001.backblazeb2.com") {
      if (request.method === "HEAD") {
        if (url.pathname !== "/file/archive-test/archives/doc.txt") return new Response(null, {status:404});
        return new Response(null, {headers: {
          "X-Bz-File-Name":"archives/doc.txt", "X-Bz-File-Id":"doc", "Content-Length":"3",
        }});
      }
      if (url.pathname.endsWith(".gif")) {
        assert.equal(decodeURIComponent(url.pathname), "/file/archive-test/archives/images/été 1.gif");
        return mockRange(request, Buffer.from("GIF89a" + ".".repeat(60)));
      }
      if (request.headers.get("Range") === "bytes=0-" + (video.length - 1))
        return new Response(video, { headers: { ETag: '"v1"' } });
      return mockRange(request, video);
    }
    if (url.pathname === "/upload") {
      const raw = Buffer.from(await request.arrayBuffer());
      const trailer = request.headers.get("X-Bz-Content-Sha1") === "hex_digits_at_end";
      const contentSha1 = createHash("sha1").update(trailer ? raw.subarray(0, -40) : raw).digest("hex");
      if (trailer) assert.equal(raw.subarray(-40).toString(), contentSha1);
      saved = {
        name: request.headers.get("X-Bz-File-Name"),
        length: request.headers.get("Content-Length"),
        bytes: raw.toString(),
        token: request.headers.get("Authorization"),
      };
      return reply({
        fileName: decodeURIComponent(saved.name),
        contentSha1,
      });
    }
    return new Response("Mock inconnu", { status: 404 });
  };
  await mf.setOptions(options(bindings, mock));
  const cookie = await login();
  const data = {
    title: "Archives",
    objective: "Tests B2",
    mode: "auto",
    folder: "archives",
    bucket: "archive-test",
    alias: "DOC",
  };
  const { id } = await (
    await status(call("/admin/projects", { cookie, method: "POST", data }), 201)
  ).json();
  const { token } = await (
    await status(call("/admin/tokens/A?project=" + id, { cookie, method: "POST" }), 201)
  ).json();
  const info = await (await call("/api/project", { token })).json();
  assert.equal(info.storage, "b2");
  assert.equal(info.alias, undefined);
  const push = (path) =>
    call("/api/storage?path=" + encodeURIComponent(path), {
      token,
      method: "POST",
      body: "abc",
      headers: { "X-Content-Sha1": "a9993e364706816aba3e25717850c26c9cd0d89d" },
    });
  await status(push("../fuite"), 400);
  await status(push("images/été.png"), 201);
  assert.deepEqual(saved, {
    name: "archives/images/%C3%A9t%C3%A9.png",
    length: "3",
    bytes: "abc",
    token: "upload-token",
  });
  const upload = (path, auth) =>
    call("/admin/storage?project=" + id + "&path=" + encodeURIComponent(path), {
      ...auth, method: "POST", body: "abc",
      headers: { "X-Content-Sha1": "a9993e364706816aba3e25717850c26c9cd0d89d" },
    });
  await status(upload("f.txt", { token }), 401);
  await status(upload("../ailleurs", { cookie }), 400);
  await status(upload("docs/note.txt", { cookie }), 201);
  assert.equal(saved.name, "archives/docs/note.txt");
  assert.deepEqual((await (await call("/api/events", { token })).json()).items, []);
  const b = (await (await call("/admin/tokens/B?project=" + id, { cookie, method: "POST" })).json()).token;
  const start = (key, role) => call("/api/start?project=" + id + "&role=" + role, { method: "POST", token: key });
  await status(start(b, "A"), 403);
  assert.equal((await (await status(start(token, "A"), 200)).json()).bucket.native, null);
  await status(call("/api/bucket?path=extra/test.txt", { token }), 403);
  await status(call("/admin/storage/scope?project="+id, {cookie,method:"POST",
    data:{allow:true,confirm:true,folder:"archives"}}),200);
  const aStart = await status(start(token, "A"), 200);
  assert.equal(aStart.headers.get("cache-control"), "no-store");
  const brain = await aStart.json();
  assert.equal(brain.bucket.native.authorizationToken, "temporary");
  assert.equal(brain.bucket.bucket, "archive-test");
  assert.equal(brain.bucket.keyPrefix, "");
  assert.doesNotMatch(JSON.stringify(brain), /fake-key|fake-id/);
  const muse = await (await status(start(b, "B"), 200)).json();
  assert.doesNotMatch(JSON.stringify(muse), /temporary|archive-test|archives|fake-key/);
  assert.equal(muse.project.mediaMaxBytes, 90 * 1048576);
  for (const path of ["bucket", "storage"]) {
    await status(call("/api/" + path, { token: b }), 403);
    await status(call("/api/" + path + "?path=x", { token: b, method: "POST", body: "abc" }), 403);
  }
  assert.deepEqual((await (await call("/api/bucket", { token })).json()).items.map(x=>x.path),
    ["archives/doc.txt", "extra/other.txt"]);
  assert.deepEqual((await (await call("/api/storage", { token })).json()).items.map(x=>x.path), ["doc.txt"]);
  await status(call("/api/bucket?path=extra/test.txt", { token, method: "POST", body: "abc" }), 201);
  assert.equal(saved.name, "extra/test.txt");
  assert.equal(saved.length, "43");
  extra = ["listAllBucketNames"];
  assert.equal((await (await start(token, "A")).json()).bucket.native, null);
  const media = (name, body) => call("/api/files?path=extra/test.txt", {
    token: b, body, method: "POST", headers: { "X-File-Name": name },
  });
  await status(media("f.txt", "texte"), 415);
  await status(media("bad.mp4", Buffer.alloc(1048577)), 415);
  const track = Buffer.alloc(1048577);
  track.write("ID3");
  await status(media("piano.mp3", track), 201);
  assert.match(saved.name, /^archives\/muse\/[0-9a-f-]+\/piano.mp3$/);
  const video = Buffer.alloc(1048577);
  video.write("ftypisom", 4);
  const delivered = await (await status(media("clip.mp4", video), 201)).json();
  assert.match(saved.name, /^archives\/muse\/[0-9a-f-]+\/clip.mp4$/);
  assert.equal(saved.length, String(video.length + 40));
  assert.equal(delivered.path, undefined);
  assert.equal(delivered.size, video.length);
  const clip = await status(call("/admin/media/" + delivered.id + "?project=" + id, {
    cookie, headers: { Range: "bytes=100-199" },
  }), 206);
  const all = await status(call("/admin/media/" + delivered.id + "?project=" + id, {
    cookie, headers: { Range: "bytes=0-" },
  }), 206);
  assert.deepEqual(Buffer.from(await all.arrayBuffer()), video);
  assert.equal(clip.headers.get("Content-Type"), "video/mp4");
  assert.equal(clip.headers.get("Content-Range"), "bytes 100-199/" + video.length);
  assert.deepEqual(Buffer.from(await clip.arrayBuffer()), video.subarray(100, 200));

  const previewPath = path => "/admin/storage?" + new URLSearchParams({ project: id, preview: "1", path });
  const url = previewPath("films/montage.mp4");
  await status(call(url), 401);
  await status(call(url, { token }), 401);
  await status(call(previewPath("../extra/video.mp4"), { cookie }), 400);
  await status(call(previewPath("test.svg"), { cookie }), 415);
  await status(call(previewPath("fausse-image.png"), { cookie }), 415);
  const linkedClip = await status(call(url, { cookie, headers: { Range: "bytes=100-199" } }), 206);
  assert.equal(linkedClip.headers.get("Content-Type"), "video/mp4");
  assert.equal(linkedClip.headers.get("Content-Disposition"), "inline");
  assert.equal(linkedClip.headers.get("Cache-Control"), "no-store");
  assert.equal(linkedClip.headers.get("Content-Range"), "bytes 100-199/" + video.length);
  assert.deepEqual(Buffer.from(await linkedClip.arrayBuffer()), video.subarray(100, 200));
  const gif = await status(call(previewPath("images/été 1.gif"), {
    cookie, headers: { Range: "bytes=0-5" },
  }), 206);
  assert.equal(gif.headers.get("Content-Type"), "image/gif");
  assert.equal(await gif.text(), "GIF89a");
  const feed = async key => (await (await call("/api/events", { token:key })).json()).items;
  assert.equal((await feed(b)).at(-1).path, undefined);
  assert.equal("archives/" + (await feed(token)).at(-1).path, saved.name);
  const twin = (await (await status(call("/admin/tokens/C?project="+id, {cookie,method:"POST"}),201)).json()).token;
  assert.doesNotMatch(await (await status(start(twin,"C"),200)).text(), /temporary|archive-test|archives|fake-key/);
  const voice = Buffer.alloc(1048577);
  voice.write("RIFF0000WAVE");
  const audio = await (await status(call("/api/files?path=extra/test.txt", {
    token:twin, body:voice, method:"POST",headers:{"X-File-Name":"prise.wav"},
  }),201)).json();
  assert.equal(audio.path,undefined);
  assert.match(saved.name, /^archives\/twin\/[0-9a-f-]+\/prise.wav$/);
  assert.equal((await feed(twin)).at(-1).path,undefined);
  const compareMedia = await status(call("/api/questions", {
    token: b, method: "POST",
    data: { text: "Le montage et le son vont-ils ensemble ?", attachments: [delivered.id, audio.id] },
  }), 201);
  const sharedMedia = (await compareMedia.json()).attachments;
  assert.deepEqual(sharedMedia.map(f => f.fileId), [delivered.id, audio.id]);
  assert.doesNotMatch(JSON.stringify(sharedMedia), /archives\/|archive-test|temporary/);

  // Le bucket déjà utilisé par Cerveau devient partagé avec un deuxième projet.
  extra = [];
  const create = folder => call("/admin/projects", { cookie, method: "POST", data: { ...data, folder } });
  const fromSecrets = { title: "Suite", objective: "Suite du film", mode: "plan", folder: "extra", reuseBucket: true };
  const reuse = path => call("/admin/" + path + "?project=" + id, { cookie, method: "POST", data: fromSecrets });
  assert.deepEqual(await (await status(reuse("storage/test"), 200)).json(), { ok: true, shared: true });
  const { id: other } = await (await status(reuse("projects"), 201)).json();
  const second = (await (await status(call("/admin/tokens/A?project=" + other, {
    cookie, method: "POST",
  }), 201)).json()).token;
  const duplicate = await status(create("ARCHIVES"), 409);
  assert.match((await duplicate.json()).error, /^Ce dossier appartient/);
  for (const [key, project, prefix, own, foreign] of [
    [token, id, "archives/", "archives/doc.txt", "extra/other.txt"],
    [second, other, "extra/", "extra/other.txt", "archives/doc.txt"],
  ]) {
    const access = (await (await status(call("/api/start?role=A&project=" + project, {
      method: "POST", token: key,
    }), 200)).json()).bucket;
    assert.equal(access.native, null);
    assert.equal(access.keyPrefix, prefix);
    assert.equal(access.shared, true);
    const root = async query => call("/api/bucket" + query, { token: key });
    const listing = await (await status(root(""), 200)).json();
    assert.ok(listing.items.some(item => item.path === own));
    assert.ok(listing.items.every(item => item.path.startsWith(prefix)));
    assert.equal(listing.items.length, project===id ? 4 : 1);
    await status(root("?path=" + foreign), 403);
    await status(root("?cursor=" + foreign), 403);
    const send = path => call("/api/bucket?path=" + path, { token: key, method: "POST", body: "abc" });
    await status(send(foreign), 403);
    await status(send(own), 201);
    assert.equal(saved.name, own);
    const relative = await (await status(call("/api/storage", { token: key }), 200)).json();
    assert.ok(relative.items.some(item => item.path === own.slice(prefix.length)));
    assert.ok(relative.items.every(item => item.path === own.slice(prefix.length) ||
      (project === id && /^(muse|twin)\//.test(item.path))));
    if (project === id) assert.equal(relative.items.filter(item=>item.path.startsWith("muse/")).length,2);
  }
  browsing = true;
  // Parcours et recherche dans un même bucket, avec marqueurs de dossier et pagination.
  const browse = (filters, project = id) => call("/admin/storage?" +
    new URLSearchParams({ project, dir: "", ...filters }), { cookie });
  const page = async (filters, project) => (await status(browse(filters, project), 200)).json();
  await status(call("/admin/storage?dir=&project=" + id), 401);
  const root = await page({});
  assert.deepEqual(root.items, [{ path: "audio", folder: true }]);
  assert.equal(root.next, "audio2/");
  assert.deepEqual((await page({ cursor: root.next })).items.map(f => f.path), ["audio2", "doc.txt"]);
  const sub = await page({ dir: "audio" });
  assert.deepEqual(sub.items, [{ path: "audio/mix", folder: true }]);
  assert.equal((await page({ dir: "audio", cursor: sub.next })).items[0].path, "audio/Été.wav");
  const firstSearch = await page({ dir: "audio", q: "ETE" });
  const lastSearch = await page({ dir: "audio", q: "ETE", cursor: firstSearch.next });
  assert.deepEqual([...firstSearch.items, ...lastSearch.items].map(f => f.path),
    ["audio/mix/été 2.wav", "audio/Été.wav"]);
  const empty = await page({ q: "doc.txt" });
  assert.deepEqual(empty.items, []);
  assert.ok(empty.next);
  assert.deepEqual((await page({ q: "fuite" }, other)).items, []);
  assert.deepEqual((await page({}, other)).items.map(f => f.path), ["other.txt"]);
  const allFiles = [];
  let cursor;
  do {
    const result = await page({ recursive: "1", ...(cursor ? { cursor } : {}) });
    allFiles.push(...result.items);
    cursor = result.next;
  } while (cursor);
  assert.deepEqual(allFiles.map(f => f.path), ["audio/mix/été 2.wav", "audio/Été.wav", "audio2/test.wav", "doc.txt"]);
  assert.ok(allFiles.every(f => f.edited === 123 && !f.folder));
  await status(browse({ dir: "../extra" }), 400);
  await status(browse({ dir: "audio", cursor: "audio2/test.wav" }), 403);
  await status(browse({ q: "a".repeat(201) }), 400);
  await status(call("/api/files/" + delivered.id, { token: second }), 404);

  const linkPost = (key, text, path = "messages") =>
    call("/api/" + path, { token: key, method: "POST", data: { text } });
  const linked = "@muse @twin Consultez [les notes](b2:doc.txt) et [le son](file:" + audio.id + ").";
  const message = await (await status(linkPost(token, linked), 201)).json();
  assert.deepEqual(message.mentions, ["B", "C"]);
  assert.equal((await feed(token)).find(item => item.id === message.id).text, linked);
  const question = await (await status(linkPost(token, "Valider [les notes](b2:doc.txt) ?", "questions"), 201)).json();
  await status(call("/admin/questions/" + question.id + "/answer?project=" + id, {
    cookie, method: "POST", data: { text: "Oui, voir [le fichier](b2:doc.txt)." },
  }), 200);
  const adminFeed = await (await status(call("/admin/events?project=" + id, { cookie }), 200)).json();
  assert.equal(adminFeed.items.find(item => item.id === message.id).text, linked);
  for (const key of [b, twin]) {
    const watch = await (await status(call("/api/watch", { token: key }), 200)).json();
    for (const items of [watch.items, await feed(key)]) {
      const row = items.find(item => item.id === message.id);
      assert.equal(row.text, linked.replace("[les notes](b2:doc.txt)", "les notes"));
    }
    const detail = await (await status(call("/api/questions/" + question.id, { token: key }), 200)).json();
    assert.equal(detail.text, "Valider les notes ?");
    assert.equal(detail.answer.text, "Oui, voir le fichier.");
    const list = await (await status(call("/api/questions", { token: key }), 200)).json();
    assert.doesNotMatch(JSON.stringify(list), /b2:doc/);
    await status(linkPost(key, "[la prise](file:" + audio.id + ")"), 201);
    await status(linkPost(key, "[secret](b2:doc.txt)"), 403);
  }
  const quoted = await (await status(call("/api/messages", {
    method: "POST", token: b, data: { replyTo: message.id, text: "Bien reçu" },
  }), 201)).json();
  assert.match(quoted.reply.text, /les notes/);
  assert.doesNotMatch(quoted.reply.text, /doc.txt|b2:/);
  const count = (await feed(token)).length;
  for (const target of ["../extra/other.txt", "/etc", "docs/%2e%2e/test", "https://example.com"])
    await status(linkPost(token, "[test](b2:" + target + ")"), 400);
  const tooMany = Array.from({ length: 11 }, (_, i) => `[plan](b2:plans/${i}.png)`).join(" ");
  await status(linkPost(token, tooMany), 400);
  await status(linkPost(token, "[ok](b2:doc.txt) et [absent](b2:doc)"), 404);
  await status(linkPost(second, "[autre projet](b2:doc.txt)"), 404);
  assert.equal((await feed(token)).length, count);

  // L’image de Cerveau dépasse la limite locale. La commande référence la pièce sans recopier ses octets.
  const largeImage = Buffer.alloc(1048577);
  largeImage.write("GIF89a");
  const input = await (await status(call("/api/files", {
    token, method: "POST", body: largeImage, headers: { "X-File-Name": "decor.gif" },
  }), 201)).json();
  assert.ok(decodeURIComponent(saved.name).startsWith("archives/pièces-jointes/"));
  const visual = await (await status(call("/api/jobs", {
    token, method: "POST", data: { ref: "DECOR", kind: "image", brief: "@muse Affiche", model: "nano-banana-3", images: [input.id] },
  }), 201)).json();
  assert.equal(visual.images[0].fileId, input.id);
  assert.doesNotMatch(JSON.stringify(visual.images), /archives|archive-test|temporary|pièces-jointes/);
});

test("Connexion B2 directe, test S3, sauvegarde, lecture et remplacement des clés", async () => {
  const host = "s3.eu-central-003.backblazeb2.com";
  const config = {
    bucket: "studio-prive", endpoint: host, keyId: "test-id", applicationKey: "test-secret",
    folder: "studio", title: "Studio", mode: "auto", objective: "Produire un film",
  };
  let authCount = 0, signedCount = 0, lastKey, signedBy, lastPrefix, namePrefix = "studio/";
  const mock = async (request) => {
    const url = new URL(request.url);
    const auth = request.headers.get("Authorization");
    const reply = (data) => new Response(JSON.stringify(data));
    if (url.pathname.endsWith("/b2_authorize_account")) {
      authCount++;
      lastKey = atob(auth.slice(6));
      if (!["test-id:test-secret", "test-new:test-replacement"].includes(lastKey))
        return new Response("Non autorisé", { status: 401 });
      return reply({
        accountId: "account", authorizationToken: "temporary",
        apiInfo: { storageApi: {
          s3ApiUrl: "https://" + host,
          apiUrl: "https://api001.backblazeb2.com",
          allowed: {
            namePrefix,
            buckets: [{ name: config.bucket, id: "only" }],
            capabilities: ["listBuckets", "readFiles", "listFiles", "writeFiles"],
          },
        } },
      });
    }
    if (url.pathname.endsWith("/b2_list_buckets"))
      return reply({ buckets: [{ bucketId: "only", bucketType: "allPrivate" }] });
    if (url.hostname === host) {
      signedCount++;
      signedBy = auth.match(/Credential=([^/]+)/)?.[1];
      assert.equal(request.method, "GET");
      assert.match(auth, /^AWS4-HMAC-SHA256 Credential=test-(id|new)\/\d+\/eu-central-003\/s3\/aws4_request/);
      if (url.searchParams.get("list-type") === "2") {
        lastPrefix = url.searchParams.get("prefix");
        assert.ok(["studio/", "studio-b/", "studio-c/"].includes(lastPrefix));
        assert.equal(url.searchParams.get("max-keys"), "1");
        return new Response("<ListBucketResult/>");
      }
      if (url.pathname === "/studio-prive/studio/son.wav")
        return mockRange(request, Buffer.from("RIFF0000WAVE" + ".".repeat(80) + "fin"));
      assert.equal(url.pathname, "/studio-prive/studio/images/%C3%A9t%C3%A9.png");
      return new Response("image");
    }
    return new Response("Inattendu", { status: 400 });
  };
  await mf.setOptions(options({ ADMIN_USERNAME: username, ADMIN_PASSWORD: password }, mock));
  const cookie = await login();
  const post = (path, data) => call("/admin/" + path, { cookie, method: "POST", data });
  const testConnection = (patch) => post("storage/test", { ...config, ...patch });
  await status(call("/admin/storage/test", { method: "POST", data: config }), 401);
  for (const endpoint of ["http://" + host, host + "/autre", host + ".example.org", "https://a@" + host])
    await status(testConnection({ endpoint }), 400);
  const missingFolder = await status(testConnection({ folder: "" }), 400);
  assert.match((await missingFolder.json()).error, /Dossier racine/);
  await status(testConnection({ applicationKey: "" }), 400);
  assert.equal(authCount, 0);
  await status(testConnection({ endpoint: "s3.us-west-004.backblazeb2.com" }), 409);
  await status(testConnection({ folder: "autre" }), 409);
  namePrefix = null;
  await status(testConnection({ bucket: "autre-bucket" }), 409);
  assert.equal(signedCount, 0);
  const probe = await status(testConnection({ endpoint: "https://" + host + "/" }), 200);
  assert.deepEqual(await probe.json(), { ok: true });
  assert.equal(signedCount, 1);
  const { id } = await (await status(post("projects", config), 201)).json();
  const admin = await (await call("/admin/events?project=" + id, { cookie })).json();
  assert.equal(admin.project.endpoint, "https://" + host);
  const callsBefore = [authCount, signedCount];
  const objective = "Produire un court métrage";
  const updated = await status(post("project/objective?project=" + id, { objective }), 200);
  assert.deepEqual(await updated.json(), { objective });
  assert.deepEqual([authCount, signedCount], callsBefore);
  const revised = await (await call("/admin/events?project=" + id, { cookie })).json();
  assert.deepEqual(revised.project, { ...admin.project, objective });
  assert.doesNotMatch(JSON.stringify(admin), /test-id|test-secret|credentials|applicationKey|keyId/);
  const { token } = await (await post("tokens/A?project=" + id, {})).json();
  const ctx = await (await call("/api/context", { token })).text();
  assert.doesNotMatch(ctx, /studio-prive|backblazeb2|test-id|test-secret|credentials|applicationKey|keyId/);
  const start = () => call("/api/start?role=A&project=" + id, { token, method: "POST" });
  namePrefix = "studio/";
  assert.equal((await (await status(start(),200)).json()).bucket.native,null);
  await status(post("storage/scope?project="+id, {allow:true,confirm:true,folder:"studio"}),200);
  const access = (await (await status(start(), 200)).json()).bucket;
  assert.equal(access.native.authorizationToken, "temporary");
  assert.equal(access.keyPrefix, "studio/");
  await status(call("/api/bucket?path=autre%2Ffichier", { token }), 403);
  namePrefix = "ailleurs/";
  const degraded = await (await status(start(), 200)).json();
  assert.ok(degraded.bucket.error);
  assert.equal(degraded.project.id, id);
  assert.doesNotMatch(JSON.stringify(degraded), /temporary|test-secret/);
  namePrefix = null;
  const edit = (patch) => post("project?project=" + id, { ...config, ...patch });
  await status(edit({ title: "Autre titre", keyId: "", applicationKey: "" }), 200);
  await status(edit({ applicationKey: "incorrect" }), 409);
  const read = () => call("/api/storage?path=images%2F%C3%A9t%C3%A9.png", { token });
  assert.equal(await (await status(read(), 200)).text(), "image");
  assert.equal(signedBy, "test-id");
  const cachedAuth = authCount;
  await status(read(), 200);
  assert.equal(authCount, cachedAuth);
  await status(edit({ keyId: "test-new", applicationKey: "test-replacement" }), 200);
  await status(read(), 200);
  assert.equal(signedBy, "test-new");
  assert.equal(lastKey, "test-new:test-replacement");
  const attach = path => post("messages?project=" + id, { storage: [{ path, size: 5 }] });
  await status(attach("../confidentiel"), 400);
  await status(attach("images/%2e%2e/autre"), 400);
  const { items: [file] } = await (await status(attach("images/été.png"), 201)).json();
  assert.equal(file.path, "images/été.png");
  assert.equal(file.name, "été.png");
  assert.equal(file.agent, "admin");
  assert.equal(await (await status(call("/api/files/" + file.id, { token }), 200)).text(), "image");
  const link = "/admin/files/" + file.id;
  assert.equal(await (await status(call(link + "?project=" + id, { cookie }), 200)).text(), "image");
  await status(call(link, { cookie }), 404);
  const { items: [audio] } = await (await status(attach("son.wav"), 201)).json();
  const sound = await status(call("/admin/media/" + audio.id + "?project=" + id, {
    cookie, headers: { Range: "bytes=-3" },
  }), 206);
  assert.equal(sound.headers.get("Content-Type"), "audio/wav");
  assert.equal(sound.headers.get("Content-Range"), "bytes 92-94/95");
  assert.equal(await sound.text(), "fin");
  const inlineAudio = await status(call("/admin/storage?project=" + id + "&preview=1&path=son.wav", {
    cookie, headers: { Range: "bytes=-3" },
  }), 206);
  assert.equal(inlineAudio.headers.get("Content-Type"), "audio/wav");
  assert.equal(await inlineAudio.text(), "fin");

  // Le projet ouvert fournit les clés, jamais le navigateur. Les deux opérations
  // vérifient les permissions de la nouvelle racine, sans créer de projet au test.
  const reuse = { title: "Nouvelle mission", objective: "Un autre film", folder: "studio-c", mode: "plan", reuseBucket: true };
  const copy = (patch = {}) => post("projects?project=" + id, { ...reuse, ...patch });
  const probeCopy = () => post("storage/test?project=" + id, { folder: reuse.folder, reuseBucket: true });
  await status(copy({ bucket: "autre-bucket" }), 400);
  await status(copy({ keyId: "test-id" }), 400);
  await status(copy({ folder: "STUDIO" }), 409);
  await status(copy({ folder: "../autre" }), 400);
  await status(edit({ reuseBucket: true }), 400);
  await status(post("storage/test?project=" + id, { ...reuse, existing: true }), 400);
  namePrefix = "studio/";
  await status(probeCopy(), 409);
  await status(copy(), 409);
  namePrefix = null;
  assert.deepEqual(await (await status(probeCopy(), 200)).json(), { ok: true, shared: true });
  assert.equal(lastPrefix, "studio-c/");
  const created = await (await status(copy(), 201)).json();
  assert.deepEqual(Object.keys(created), ["id"]);
  await status(copy(), 409);
  const dashboard = await (await status(call("/admin/events?project=" + created.id, { cookie }), 200)).json();
  assert.equal(dashboard.project.folder, reuse.folder);
  assert.equal(dashboard.project.bucket, config.bucket);
  assert.equal(dashboard.project.endpoint, "https://" + host);
  assert.equal(dashboard.project.objective, reuse.objective);
  assert.deepEqual(dashboard.items, []);
  assert.ok(dashboard.agents.every(a => !a.created));
  assert.doesNotMatch(JSON.stringify(dashboard), /test-new|test-replacement|keyId|applicationKey|credentials/);
  const copied = (await (await post("tokens/A?project=" + created.id, {})).json()).token;
  const openCopy = async () => (await (await status(call("/api/start?role=A", {
    token: copied, method: "POST",
  }), 200)).json()).bucket;
  const connection = await openCopy();
  assert.equal(connection.keyPrefix, "studio-c/");
  assert.equal(connection.native, null);
  assert.equal(lastKey, "test-new:test-replacement");
  await status(call("/api/bucket?path=studio%2Fson.wav", { token: copied }), 403);

  // Deux configurations chiffrées indépendantes pour un seul bucket.
  const second = { ...config, title: "Studio B", folder: "studio-b" };
  const conflict = await status(testConnection({ folder: "STUDIO" }), 409);
  assert.match((await conflict.json()).error, /^Ce dossier appartient/);
  const sharedTest = await status(testConnection(second), 200);
  assert.equal((await sharedTest.json()).shared, true);
  const added = await (await status(post("projects", second), 201)).json();
  const other = (await (await post("tokens/A?project=" + added.id, {})).json()).token;
  await status(post("project?project=" + added.id, { ...second, keyId: "", applicationKey: "" }), 200);
  const otherStart = await status(call("/api/start?role=A", { token: other, method: "POST" }), 200);
  assert.equal((await otherStart.json()).bucket.keyPrefix, "studio-b/");
  assert.equal(lastKey, "test-id:test-secret");
  const beforeShared = authCount;
  assert.equal((await (await status(start(), 200)).json()).bucket.native, null);
  assert.equal(authCount,beforeShared);
  await status(call("/api/bucket?path=studio-b%2Fson.wav", { token }), 403);
  await status(call("/api/bucket?path=studio%2Fson.wav", { token: other }), 403);
  assert.equal(await (await status(read(), 200)).text(), "image");
  await status(edit({}), 200);
  assert.equal(lastKey, "test-id:test-secret");
  const previousAuth = authCount;
  assert.equal((await openCopy()).keyPrefix, "studio-c/");
  assert.equal(authCount,previousAuth);
});

test("Seul le dashboard authentifié peut relire le token courant du bon rôle et projet", async () => {
  const cookie = await login();
  const a = await issue(cookie, "A");
  const b = await issue(cookie, "B");
  const path = "/admin/tokens/A";
  const read = async (url) => {
    const response = await status(call(url, { cookie }), 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return (await response.json()).token;
  };
  await status(call(path), 401);
  await status(call(path, { token: a }), 401);
  await status(call(path, { cookie, headers: { "X-Salon": "" } }), 403);
  await status(call("/api/tokens/A", { token: b }), 404);
  assert.equal(await read(path), a);
  assert.equal(await read("/admin/tokens/B"), b);
  const data = { title: "Test", folder: "relire", objective: "Relire", mode: "auto" };
  const { id } = await (await status(call("/admin/projects", { method: "POST", cookie, data }), 201)).json();
  const other = path + "?project=" + id;
  await status(call(other, { cookie }), 404);
  const { token } = await (await status(call(other, { cookie, method: "POST" }), 201)).json();
  assert.equal(await read(other), token);
  assert.notEqual(token, a);
  const events = await (await call("/admin/events", { cookie })).text();
  assert.doesNotMatch(events, /ia_[0-9a-f]{64}|sealed/);
  const renewed = await issue(cookie, "A");
  assert.notEqual(renewed, a);
  assert.equal(await read(path), renewed);
  await status(call("/api/me", { token: a }), 401);
  await status(call(path, { cookie, method: "DELETE" }), 200);
  await status(call(path, { cookie }), 404);
  assert.equal(await read(other), token);
  assert.equal(await read("/admin/tokens/B"), b);
  await status(call("/admin/logout", { cookie, method: "POST" }), 200);
  await status(call("/admin/tokens/B", { cookie }), 401);
});

test("Le serveur limite les tentatives de connexion", async () => {
  for (let i = 0; i < 9; i++)
    await status(
      call("/admin/login", { method: "POST", data: { username, password: "incorrect" } }),
      i < 8 ? 401 : 429,
    );
});

test("Sans secrets, aucune lecture ni création de token", async () => {
  await mf.setOptions(options({}));
  await status(call("/admin/login", { method: "POST", data: { username, password } }), 503);
  await status(call("/admin/events"), 503);
  await status(call("/api/events"), 503);
});

test("Un token de l’ancien salon devient consultable à sa prochaine utilisation, sans rotation", async (t) => {
  const token = "ia_" + randomBytes(32).toString("hex");
  const legacy = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    compatibilityDate: "2026-12-17",
    durableObjects: { SALON: { className: "Salon", useSQLite: true } },
    script: `
      import { DurableObject } from "cloudflare:workers";
      export class Salon extends DurableObject {
        async fetch(req) {
          const hash = await crypto.subtle.digest("SHA-256", await req.arrayBuffer());
          const sql = this.ctx.storage.sql;
          sql.exec("CREATE TABLE agents (id TEXT PRIMARY KEY, hash BLOB, created INTEGER)");
          sql.exec("CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, objective TEXT NOT NULL, mode TEXT NOT NULL, folder TEXT NOT NULL UNIQUE COLLATE NOCASE, bucket TEXT UNIQUE COLLATE NOCASE, alias TEXT, state TEXT NOT NULL DEFAULT 'ready', last INTEGER, alert INTEGER, reminded INTEGER, seen INTEGER NOT NULL DEFAULT 0, approved INTEGER NOT NULL DEFAULT 0, muse INTEGER)");
          sql.exec("INSERT INTO projects(id,title,objective,mode,folder,bucket,alias) VALUES(1,'Projet historique','Créer un film','auto','film','ancien-test','TEST')");
          sql.exec("INSERT INTO agents VALUES ('A', ?, 123)", hash);
          sql.exec("CREATE TABLE questions(id INTEGER PRIMARY KEY,agent TEXT,time INTEGER,text TEXT,kind TEXT,options TEXT,answer TEXT,answered INTEGER)");
          sql.exec("INSERT INTO questions VALUES(1,'B',123,'Confidentiel','text','[]',NULL,NULL)");
          return new Response("OK");
        }
      }
      export default {
        fetch(req, env, ctx) { return ctx.exports.Salon.getByName("principal").fetch(req); }
      };
    `,
  }));
  t.after(() => legacy.dispose());
  await status(legacy.dispatchFetch(origin, { method: "POST", body: token }), 200);
  await legacy.setOptions(options({ ADMIN_USERNAME: username, ADMIN_PASSWORD: password }));
  const headers = { Origin: origin, "X-Salon": "dashboard", "Content-Type": "application/json" };
  const session = await status(legacy.dispatchFetch(origin + "/admin/login", {
    method: "POST", headers, body: JSON.stringify({ username, password }),
  }), 200);
  headers.Cookie = session.headers.get("set-cookie").split(";")[0];
  const read = () => legacy.dispatchFetch(origin + "/admin/tokens/A", { headers });
  const use = (value) => legacy.dispatchFetch(origin + "/api/me", {
    headers: { Authorization: "Bearer " + value },
  });
  const history = await (await status(legacy.dispatchFetch(origin + "/admin/events", { headers }), 200)).json();
  assert.equal(history.project.title, "Projet historique");
  assert.equal(history.project.bucket, "ancien-test");
  await status(read(), 409);
  await status(use("ia_" + "0".repeat(64)), 401);
  await status(read(), 409);
  await status(use(token), 200);
  const authA = { Authorization: "Bearer " + token };
  await status(legacy.dispatchFetch(origin + "/api/questions/1", { headers: authA }), 404);
  const old = await status(legacy.dispatchFetch(origin + "/admin/questions/1/answer", {
    method: "POST", headers, body: JSON.stringify({ text: "Réponse historique" }),
  }), 200);
  assert.equal((await old.json()).shared, false);
  assert.deepEqual((await (await legacy.dispatchFetch(origin + "/api/events", { headers: authA })).json()).items, []);

  assert.equal((await (await status(read(), 200)).json()).token, token);
});
