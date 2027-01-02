import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";

test("Le client confine les fichiers au bon dossier, y compris en téléchargement", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "echange-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, "projet");
  await mkdir(cwd);
  await writeFile(join(base, "hors.md"), "privé");
  await writeFile(join(cwd, "note.md"), "autorisé");
  if (process.platform !== "win32") await symlink(base, join(cwd, "lien"));
  const server = createServer((req, res) => {
    if (req.url === "/api/project")
      return res.end(JSON.stringify({ objective: "Test", folder: "projet" }));
    if (req.url === "/api/files/2") return res.end("texte");
    res.writeHead(400);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const run = (dir, ...args) =>
    promisify(execFile)(process.execPath, [resolve("ia.js"), ...args], {
      cwd: dir,
      env: {
        ...process.env,
        ECHANGE_URL: "http://127.0.0.1:" + server.address().port,
        ECHANGE_TOKEN: "test",
      },
    });
  await assert.rejects(run(base, "envoyer", "hors.md"), /racine du dossier/);
  for (const cmd of ["envoyer", "sauver", "deposer"]) {
    await assert.rejects(run(cwd, cmd, "../hors.md"), /Chemin local refusé/);
    await assert.rejects(run(cwd, cmd, join(base, "hors.md")), /Chemin local refusé/);
    if (process.platform !== "win32") await assert.rejects(run(cwd, cmd, "lien/hors.md"), /lien refusé/);
  }
  await assert.rejects(run(cwd, "recevoir", "2", "../copie"), /Chemin local refusé/);
  await assert.rejects(run(cwd, "recevoir", "2", "note.md"), /EEXIST/);
  await run(cwd, "recevoir", "2", "copie");
  assert.equal(await readFile(join(cwd, "copie"), "utf8"), "texte");
  assert.equal(await readFile(join(cwd, "note.md"), "utf8"), "autorisé");
});

test("Le client transmet les crédits de Muse et adresse une commande audio à Muse", async (t) => {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.end(JSON.stringify({ url: req.url, body: raw && JSON.parse(raw) }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const run = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [resolve("ia.js"), ...args], {
      env: { ...process.env, ECHANGE_URL: "http://127.0.0.1:" + server.address().port, ECHANGE_TOKEN: "test" },
    });
    return JSON.parse(stdout);
  };
  assert.deepEqual(await run("suite", "Contrôler le son"), {
    url: "/api/work", body: { next: "Contrôler le son" },
  });
  assert.deepEqual((await run("final", "Prêt")).body, { text: "Prêt", final: true });
  assert.deepEqual(await run("repondre", "#42", "Merci", "57"), {
    url: "/api/messages", body: { replyTo: 42, text: "Merci", attachments: [57] },
  });
  assert.deepEqual(await run("reagir", "42", "retirer"), {
    url: "/api/reactions", body: { event: 42, reaction: null },
  });
  assert.deepEqual((await run("dire", "@muse Bonjour")).body, { text: "@muse Bonjour" });
  const delivery = "Voici [la vidéo](b2:montages/Été (2).mp4) et [le son](file:42).";
  assert.deepEqual((await run("final", delivery)).body, { text: delivery, final: true });
  const files = [{ fileId: 12, label: "Avec titre" }, { fileId: 13, label: "Sans titre" }];
  assert.deepEqual((await run("variantes", "Quel visuel ?", "12", "Avec titre", "13", "Sans titre")).body,
    { text: "Quel visuel ?", files });
  assert.deepEqual((await run("joindre", "Un avis ?", "12", "Avec titre")).body,
    { text: "Un avis ?", attachments: files.slice(0, 1) });
  await assert.rejects(run("variantes", "Quel visuel ?", "12", "Seul"), /identifiant/);
  assert.deepEqual(await run("vu", "12"), { url: "/api/seen", body: { event: 12 } });
  assert.equal((await run("credits")).url, "/api/flow-credits");
  assert.deepEqual((await run("credits", "start", "0")).body, { reason: "start", remaining: 0, job: null });
  assert.deepEqual((await run("credits", "generation", "indisponible", "42")).body,
    { reason: "generation", remaining: null, job: 42 });
  assert.deepEqual((await run("commander", "SC1", "image", "--muse", "--modele", "nano-banana-3",
    "--images", "30,11,45", "Respecter les couleurs")).body, {
    ref: "SC1", kind: "image", assignee: "B", model: "nano-banana-3", images: [30, 11, 45], brief: "Respecter les couleurs",
  });
  await assert.rejects(run("commander", "SC1", "image", "--images", "12,,13", "Portrait"), /numéros/);
  assert.equal((await run("commander", "FLOW", "music", "--muse", "Piano")).body.assignee, "B");
  await assert.rejects(run("credits", "generation", "-1"), /Utilisez credits/);
});

test("Le client s’identifie et distingue Cloudflare 1010 des refus JSON du Worker", async (t) => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push([req.method, req.headers["user-agent"]]);
    res.writeHead(403);
    res.end(req.method === "GET"
      ? "error code: 1010\nconfidentiel"
      : JSON.stringify({ error: "Commande réservée à l’autre agent." }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const run = (...args) => promisify(execFile)(process.execPath, [resolve("ia.js"), ...args], {
    env: { ...process.env, ECHANGE_URL: "http://127.0.0.1:" + server.address().port, ECHANGE_TOKEN: "test" },
  });
  await assert.rejects(run("moi"), (err) => {
    assert.match(err.stderr, /403 Cloudflare 1010.*User-Agent/);
    assert.doesNotMatch(err.stderr, /confidentiel/);
    return true;
  });
  await assert.rejects(run("dire", "Bonjour"), /403 Commande réservée à l’autre agent/);
  assert.deepEqual(calls, [["GET", "Echange-IA/1.0"], ["POST", "Echange-IA/1.0"]]);
});

test("Veille du client · respecte les délais du Worker et continue si l’autre IA a déjà prévenu", async () => {
  // Remplacer l’horloge et le réseau du seul processus enfant.
  const setup = `
    import timers from "node:timers/promises";
    import { syncBuiltinESMExports } from "node:module";
    Date.now = () => 1;
    timers.setTimeout = async ms => console.log(JSON.stringify({ ms }));
    syncBuiltinESMExports();
    const frames = [
      {pollSeconds:180}, {pollSeconds:90},
      {pollSeconds:1800,reminder:{incident:1,message:"Relancer"}},
      {pollSeconds:1800,reminder:{incident:2,message:"Relancer"}},
      {pollSeconds:90}, {stop:true}
    ];
    globalThis.fetch = async (url, opts) => {
      if (url.pathname === "/api/watch") return Response.json(frames.shift());
      if (url.pathname !== "/api/remind") throw Error("Route inattendue");
      if (JSON.parse(opts.body).incident === 1) return Response.json({sent:true});
      return Response.json({error:"Déjà transmis"}, {status:409});
    };
  `;
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(setup), resolve("ia.js"), "veille"],
    { timeout: 8000, env: { ...process.env, ECHANGE_URL: "https://salon.test", ECHANGE_TOKEN: "test" } },
  );
  assert.equal(stderr, "");
  const rows = stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(rows.filter((r) => r.ms).map((r) => r.ms), [180000, 90000, 1800000, 1800000, 90000]);
  assert.deepEqual(rows.filter((r) => r.notification).map((r) => r.notification.incident), [1]);
  assert.equal(rows.at(-1).stop, true);
});
