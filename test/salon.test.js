import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const origin = "https://salon.test";
const username = "admin";
const password = randomBytes(24).toString("hex");
const options = (bindings) =>
  convertV4MiniflareOptions({
    modules: true,
    scriptPath: ".cloudflare/output/v1/workers/default/bundle/index.js",
    compatibilityDate: "2026-12-17", // version de workerd fournie par Miniflare
    durableObjects: { SALON: { className: "Salon", useSQLite: true } },
    bindings,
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
  await status(call(resource, { token: b }), 404);
  await status(call(resource), 401);
  assert.equal((await (await call("/api/questions", { token: b })).json()).items.length, 0);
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
  assert.ok(!shared.items.some((item) => item.text === q.text || item.text === answer.answer.text));
});

test("Comparatif privé, fichiers partagés, choix validé par le serveur", async () => {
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
  await status(call("/api/questions/" + q.id, { token: b }), 404);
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
