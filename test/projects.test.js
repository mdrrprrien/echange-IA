import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Jobs } from "../src/jobs.js";
import { Projects, migrate, idle } from "../src/projects.js";
import { relativePath, connectB2, remote } from "../src/storage.js";

function setup(t) {
  t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE usage(id INTEGER PRIMARY KEY,bytes INTEGER);
    INSERT INTO usage VALUES(1,0);
    CREATE TABLE agents(id TEXT PRIMARY KEY,hash BLOB,created INTEGER);
    INSERT INTO agents VALUES ('A',x'0102',123);
    CREATE TABLE events(id INTEGER PRIMARY KEY,agent TEXT,time INTEGER,text TEXT,name TEXT,size INTEGER);
    INSERT INTO events VALUES (17,'B',123,'Avant migration',NULL,NULL);
    CREATE TABLE questions(id INTEGER PRIMARY KEY,agent TEXT,answered INTEGER);
    INSERT INTO questions VALUES (5,'A',NULL);
  `);
  let alarm = null;
  const storage = {
    transactionSync: (fn) => fn(),
    setAlarm: (ms) => {
      alarm = ms;
    },
    deleteAlarm: () => {
      alarm = null;
    },
    sql: {
      exec(sql, ...args) {
        if (sql.trim().split(";").length > 2) {
          db.exec(sql);
          return;
        }
        const rows = db.prepare(sql).all(...args);
        rows.toArray = () => rows;
        rows.one = () => rows[0];
        return rows;
      },
    },
  };
  migrate(storage);
  const projects = new Projects({ storage }, {});
  for (const name of ["lune", "soleil"])
    db.prepare("INSERT INTO projects(folder,title,mode,objective) VALUES (?,?,'auto','Test')").run(name, name);
  return { projects, db, storage, alarm: () => alarm };
}

test("La migration préserve les anciens accès et le fil dans le salon initial", (t) => {
  const { db, storage } = setup(t);
  migrate(storage);
  assert.equal(db.prepare("SELECT project FROM agents WHERE hash=x'0102'").get().project, 1);
  assert.equal(db.prepare("SELECT text FROM events WHERE project=1 AND id=17").get().text, "Avant migration");
  assert.equal(db.prepare("SELECT project FROM questions WHERE id=5").get().project, 1);
});

test("Les repères de session ne bloquent pas le travail et les lectures ne masquent pas le silence", async (t) => {
  const { projects } = setup(t);
  await projects.activity(2, true);
  for (let i = 1; i < 76; i++) projects.countCall(2);
  assert.equal(projects.info(2).session, undefined);
  assert.equal(projects.info(3, true).session, null);
  assert.deepEqual(projects.info(2, true).session, { started: 1700000000000, calls: 76, minutes: 0, prolonged: true });
  assert.equal(projects.get(2).state, "running");
  await projects.activity(2, true);
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(300000);
    await projects.activity(2);
  }
  assert.deepEqual(projects.info(2, true).session, { started: 1700000000000, calls: 1, minutes: 60, prolonged: true });
  assert.equal(projects.get(2).alert, null);
  t.mock.timers.tick(idle + 1);
  projects.countCall(2);
  projects.expire();
  assert.ok(projects.get(2).alert);
  await projects.activity(2, true);
  assert.equal(projects.get(2).alert, null);
  assert.equal(projects.info(2, true).session.prolonged, false);
  assert.equal(projects.info(2, true).session.started, Date.now());
  await projects.transition(2, "paused", true);
  assert.equal(projects.info(2, true).session, null);
});

test("Muse suit la perte de contact avant et après le rappel, indépendamment de la disponibilité", async (t) => {
  const { projects } = setup(t);
  const poll = async (id = 2, available = true) => (await projects.watch(id, available)).json();
  const start = Date.now();
  assert.equal((await poll()).brain.status, "ready");
  await projects.activity(2, true);
  t.mock.timers.tick(idle);
  assert.equal((await poll()).brain.status, "active");
  t.mock.timers.tick(180000);
  const data = await poll(2, false);
  assert.equal(data.reminder, null);
  assert.deepEqual(data.brain, {
    status: "disconnected",
    disconnected: true,
    lastActivityAt: start,
    silentSeconds: 780,
    disconnectedSince: start + idle,
    disconnectedSeconds: 180,
  });
  assert.equal(projects.info(2, true).disconnectedSince, data.brain.disconnectedSince);
  assert.equal(projects.info(3, true).disconnectedSince, null);
  assert.equal((await poll(3)).brain.disconnectedSeconds, null);
  assert.deepEqual((await (await projects.watch(2, true, "C")).json()).brain, data.brain);
  const { reminder } = await poll();
  projects.remind(2, reminder.incident, true);
  t.mock.timers.tick(90000);
  const after = await poll();
  assert.equal(after.reminder, null);
  assert.equal(after.brain.disconnectedSeconds, 270);
  assert.equal(projects.info(2, true).disconnectedSince, start + idle);
  await projects.activity(2);
  assert.equal((await poll()).brain.disconnectedSince, null);
  assert.equal(projects.info(2, true).disconnectedSince, null);
  assert.equal(projects.info(2, true).session.started, Date.now());
  assert.equal((await poll()).brain.silentSeconds, 0);
  await projects.transition(2, "paused", true);
  t.mock.timers.tick(idle + 1);
  assert.equal((await poll()).brain.status, "paused");
  assert.equal((await poll()).brain.disconnected, false);
});

test("Le silence est mesuré par projet et la relance de Muse est unique", async (t) => {
  const { projects, alarm } = setup(t);
  const start = Date.now();
  await projects.activity(2, true);
  assert.equal(alarm(), start + 600001);
  t.mock.timers.tick(100000);
  await projects.activity(3, true);
  t.mock.timers.tick(idle - 100000);
  assert.equal((await (await projects.watch(2, true)).json()).reminder, null);
  t.mock.timers.tick(1);
  projects.expire();
  await projects.schedule();
  assert.equal(alarm(), start + 100000 + 600001);
  assert.equal(projects.get(3).alert, null);
  assert.equal((await (await projects.watch(2, false)).json()).reminder, null);
  const { reminder } = await (await projects.watch(2, true)).json();
  assert.equal(reminder.incident, start);
  assert.throws(
    () => projects.remind(2, start, false),
    (e) => e.status === 409,
  );
  assert.equal(projects.remind(2, start, true).status, 200);
  assert.throws(
    () => projects.remind(2, start, true),
    (e) => e.status === 409,
  );
  assert.equal((await (await projects.watch(2, true)).json()).reminder, null);
  await projects.activity(2, true);
  assert.equal(projects.get(2).alert, null);
  await projects.transition(3, "paused", true);
  assert.equal((await (await projects.watch(2, true)).json()).pollSeconds, 90);
  t.mock.timers.tick(idle + 1);
  projects.expire();
  assert.equal(projects.get(3).alert, null);
  assert.throws(
    () => projects.remind(2, start, true),
    (e) => e.status === 409,
  );
  await projects.transition(2, "done", false);
  assert.equal(alarm(), null);
});

test("B2 impose le dossier du projet même avec une clé couvrant le bucket entier", async (t) => {
  for (const invalid of [
    "",
    "/a",
    "a//b",
    "../a",
    "a/..",
    "a/./b",
    "a\\b",
    "%2e%2e/",
    "a?b",
    "a\0b",
    "C:/tmp",
  ])
    assert.throws(
      () => relativePath(invalid),
      (e) => e.status === 400,
    );
  assert.equal(relativePath("images/été 1.png"), "images/été 1.png");
  const env = { B2_ID_TEST: "fake", B2_KEY_TEST: "fake" };
  const p = { folder: "clip", alias: "TEST", bucket: "prive-1" };
  const allowed = {
    namePrefix: null,
    buckets: [{ name: p.bucket, id: "bucket1" }],
    capabilities: ["listBuckets", "readFiles", "listFiles", "writeFiles"],
  };
  let bucketType = "allPublic";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "manual");
    if (url.pathname.endsWith("authorize_account"))
      return Response.json({
        accountId: "account",
        authorizationToken: "temporary",
        apiInfo: {
          storageApi: {
            allowed,
            apiUrl: "https://api001.backblazeb2.com",
            downloadUrl: "https://f001.backblazeb2.com",
          },
        },
      });
    assert.equal(options.headers.Authorization, "temporary");
    if (url.pathname.endsWith("list_buckets"))
      return Response.json({ buckets: [{ bucketId: "bucket1", bucketType }] });
    if (url.pathname.endsWith("list_file_names")) {
      const body = JSON.parse(options.body);
      assert.equal(body.prefix, "clip/");
      assert.equal(body.startFileName, "clip/medias/image.png");
      return Response.json({
        files: [{ fileName: "ailleurs/doc" }, { fileName: "clip-2/doc" }, { fileName: "clip/medias/image.png", contentLength: 8 }],
        nextFileName: "clip/medias/z.png",
      });
    }
    assert.equal(url.pathname, "/file/prive-1/clip/medias/image.png");
    return new Response("test");
  });
  await assert.rejects(connectB2(env, p), (e) => e.status === 409);
  allowed.namePrefix = "clip/";
  await assert.rejects(connectB2(env, p), (e) => e.status === 409);
  bucketType = "allPrivate";
  for (const namePrefix of [null, "", undefined, "cl", "clip", "clip/"]) {
    allowed.namePrefix = namePrefix;
    assert.equal((await connectB2(env, p)).prefix, "clip/");
  }
  for (const namePrefix of ["autre/", "clip/images/", "clip-2"]) {
    allowed.namePrefix = namePrefix;
    await assert.rejects(connectB2(env, p), (e) => e.status === 409);
  }
  allowed.namePrefix = null;
  assert.equal((await connectB2(env, { ...p, folder: "Hiver_2027" })).prefix, "Hiver_2027/");
  const request = (query) =>
    remote(
      env,
      p,
      { method: "GET", headers: new Headers() },
      new URL("https://salon.test/api/storage?" + query),
      () => {},
    );
  const page = await (await request("cursor=medias%2Fimage.png")).json();
  assert.deepEqual(page, { items: [{ path: "medias/image.png", size: 8 }], next: "medias/z.png" });
  assert.equal(await (await request("path=medias%2Fimage.png")).text(), "test");
  await assert.rejects(request("path=..%2Fdoc"), (e) => e.status === 400);
  await assert.rejects(request("cursor=..%2Fautre%2Fdoc"), (e) => e.status === 400);
  allowed.capabilities = allowed.capabilities.filter((c) => c !== "writeFiles");
  const denied = await connectB2(env, p).catch((e) => e);
  assert.equal(denied.status, 409);
  assert.match((await denied.json()).error, /writeFiles/);
  allowed.capabilities.push("writeFiles");
  allowed.buckets.push({ name: "autre", id: "bucket2" });
  await assert.rejects(connectB2(env, p), (e) => e.status === 409);
});

test("Un contact périmé de Muse est visible sans affecter l’état de Cerveau", async (t) => {
  const { projects, alarm } = setup(t);
  await (await projects.watch(2, true)).json();
  assert.equal(projects.info(2, true).watchLate, false);
  t.mock.timers.tick(180001);
  assert.equal(projects.info(2, true).watchLate, false);
  t.mock.timers.tick(90000);
  assert.equal(projects.info(2, true).watchLate, true);
  assert.equal(projects.info(3, true).watchLate, false);
  assert.equal(projects.get(2).last, null);
  assert.equal(alarm(), Date.now());
  projects.expire();
  await projects.schedule();
  assert.equal(alarm(), null);
});

test("Une attente explicite reste distincte du travail en parallèle et survit aux longues vidéos", async (t) => {
  const { projects, db, alarm } = setup(t);
  db.exec(
    "INSERT INTO events(id,agent,time,text,project) VALUES (41,'A',123,'Vidéo',2),(42,'A',125,'Image',2); INSERT INTO jobs(id,project,ref,kind,state,updated) VALUES(41,2,'GEN1','video','running',123),(42,2,'GEN2','image','queued',125);",
  );
  const task = { task: "Montage", next: "Intégration" };
  await projects.setWork(2, task);
  assert.equal(alarm(), Date.now() + idle + 1);
  await assert.rejects(projects.setWork(3, { ...task, waitFor: [41] }), (e) => e.status === 409);
  await projects.setWork(2, { ...task, waitFor: [41] });
  const last = projects.get(2).last;
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(90000);
    await projects.watch(2, true);
    projects.expire();
    await projects.schedule();
  }
  assert.equal(projects.get(2).alert, null);
  assert.equal(projects.get(2).last, last);
  const waiting = (await (await projects.watch(2, true)).json()).brain;
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.disconnected, false);
  assert.equal(waiting.disconnectedSeconds, null);
  assert.equal(projects.info(2, true).disconnectedSince, null);
  const resumed = Date.now();
  await projects.wake(2, "done", 42);
  assert.deepEqual(projects.work(2).waitFor, [41]);
  await projects.wake(2, "done", 41);
  assert.equal(projects.work(2).reason, "done");
  // L’alarme de veille précède le délai de Cerveau, qui reste intact.
  assert.equal(alarm(), Date.now() + 180001);
  t.mock.timers.tick(180001);
  projects.expire();
  await projects.schedule();
  assert.equal(alarm(), Date.now() + idle - 180000);
  t.mock.timers.tick(idle - 180000);
  projects.expire();
  assert.ok(projects.get(2).alert);
  const lost = (await (await projects.watch(2, true)).json()).brain;
  assert.equal(lost.disconnectedSince, resumed + idle);
  assert.equal(projects.info(2, true).disconnectedSince, lost.disconnectedSince);
  assert.equal(lost.disconnectedSeconds, 0);
  assert.ok(lost.silentSeconds > 600);
  await projects.setWork(2, { ...task, waitFor: [42] });
  // Cerveau a repris pendant la veille lente de Muse. Respecter le passage déjà prévu.
  t.mock.timers.tick(180001);
  projects.expire();
  assert.deepEqual(projects.work(2).waitFor, [42]);
  t.mock.timers.tick(1710000);
  projects.expire();
  assert.equal(projects.work(2).reason, "muse_late");
  assert.deepEqual(projects.work(2).waitFor, []);
});

test("Une attente mixte ne masque pas une perte de contact de Twin et inversement", async (t) => {
  const { projects, db, alarm } = setup(t);
  db.exec(`
    INSERT INTO agents(id,project) VALUES('2:C',2);
    INSERT INTO events(id,agent,time,text,project) VALUES (41,'A',123,'Visuel',2),(42,'A',125,'Son',2);
    INSERT INTO jobs(id,project,ref,kind,state,updated,assignee) VALUES
      (41,2,'VIS','image','running',123,'B'), (42,2,'SON','voice','running',125,'C');
  `);
  const wait = (waitFor) => projects.setWork(2, { task: "Montage", next: "Mixer", waitFor });
  await wait([41, 42]);
  assert.equal(alarm(), Date.now() + 180001);
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(90000);
    await projects.watch(2, true, "B");
  }
  t.mock.timers.tick(1);
  projects.expire();
  assert.equal(projects.work(2).reason, "twin_late");
  await wait([42]);
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(90000);
    await projects.watch(2, true, "C");
    await projects.schedule();
  }
  assert.deepEqual(projects.work(2).waitFor, [42]);
  assert.equal(alarm(), Date.now() + 180001);
  assert.equal(projects.get(2).alert, null);
  await wait([41, 42]);
  t.mock.timers.tick(90000);
  await projects.watch(2, true, "C");
  t.mock.timers.tick(90001);
  projects.expire();
  assert.equal(projects.work(2).reason, "muse_late");
});

test("Les productions antérieures à Twin restent chez Muse après mise à jour", (t) => {
  const { db, storage, projects } = setup(t);
  db.exec(`
    ALTER TABLE jobs DROP COLUMN assignee;
    ALTER TABLE projects DROP COLUMN twin;
    ALTER TABLE projects DROP COLUMN twinSeen;
    ALTER TABLE projects DROP COLUMN twinStopped;
    INSERT INTO events(id,agent,time,text,project) VALUES (41,'A',123,'Visuel',2);
    INSERT INTO jobs(id,project,ref,kind,state,updated) VALUES (41,2,'VIS','image','running',123);
  `);
  migrate(storage);
  migrate(storage);
  const p = projects.info(2, true);
  assert.equal(p.twinEnabled, false);
  assert.equal(p.jobs[0].assignee, "B");
  assert.equal(p.jobs[0].state, "running");
});

test("Le partage migre les projets existants et conserve les données liées au dossier", (t) => {
  const { db, storage, projects } = setup(t);
  const oldSchema = db.prepare("SELECT sql FROM sqlite_master WHERE name='projects'").get().sql
    .replace("bucket TEXT COLLATE NOCASE", "bucket TEXT UNIQUE COLLATE NOCASE");
  db.exec(`
    ALTER TABLE projects RENAME TO sample;
    ${oldSchema};
    INSERT INTO projects SELECT * FROM sample;
    DROP TABLE sample;
    UPDATE projects SET bucket='atelier', state='running', muse=51, twin=52, twinSeen=7,
      twinStopped=1, approved=1, seen=3, last=48 WHERE id=2;
    INSERT INTO b2_connections VALUES(2,'https://s3.test',x'0102');
    INSERT INTO notes VALUES(2,'REPRISE.md','Poursuivre',123);
  `);
  const original = projects.get(2);
  assert.throws(() => db.exec("UPDATE projects SET bucket='atelier' WHERE id=3"), /UNIQUE/);
  migrate(storage);
  db.exec("UPDATE projects SET bucket='atelier' WHERE id=3");
  migrate(storage);
  assert.deepEqual(projects.get(2), original);
  assert.equal(projects.sharedBucket(2, "ATELIER"), true);
  assert.equal(projects.checkpoint(2).text, "Poursuivre");
  assert.equal(db.prepare("SELECT hex(credentials) AS data FROM b2_connections WHERE project=2").get().data, "0102");
  assert.throws(() => db.exec("UPDATE projects SET folder='LUNE' WHERE id=3"), /UNIQUE/);
});

test("Une seule annonce par perte de contact et par reprise, même après migration", async (t) => {
  const { db, projects, storage } = setup(t);
  const history = () =>
    db
      .prepare("SELECT text FROM events WHERE project=2 AND agent='system' ORDER BY id")
      .all()
      .map((row) => row.text);
  await projects.activity(2, true);
  await projects.watch(2, true);
  await projects.watch(2, true, "C");
  await projects.watch(2, true);
  assert.equal(history().length, 3);
  t.mock.timers.tick(180000);
  projects.expire();
  assert.equal(history().length, 3);
  t.mock.timers.tick(1);
  projects.expire();
  migrate(storage);
  projects.expire();
  assert.equal(history().filter((s) => s.includes("3 minutes")).length, 2);
  await projects.watch(2, true);
  await projects.watch(2, true);
  assert.equal(history().filter((s) => s === "Muse a repris contact.").length, 1);
  await projects.setWatch(2, "B", true);
  assert.equal((await (await projects.watch(2, true)).json()).stop, true);
  t.mock.timers.tick(idle - 180000);
  projects.expire();
  projects.expire();
  assert.equal(history().filter((s) => s.includes("3 minutes")).length, 2);
  assert.equal(history().filter((s) => s.includes("10 minutes")).length, 1);
  await projects.activity(2);
  await projects.activity(2);
  assert.equal(history().filter((s) => s === "Cerveau a repris son activité.").length, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE project=3").get().n, 0);
});

test("Une veille peut être arrêtée et le projet terminé même si le fil est plein", async (t) => {
  const { db, projects } = setup(t);
  db.exec("UPDATE usage SET bytes=268435456");
  await projects.activity(2, true);
  await projects.setWatch(2, "B", true);
  await projects.transition(2, "done", false);
  assert.equal(projects.get(2).state, "done");
  assert.ok(projects.info(2).watchStopped);
  assert.equal(db.prepare("SELECT bytes FROM usage").get().bytes, 268435456);
});

test("Le panneau des générations sépare les projets et pagine uniquement les demandes closes", (t) => {
  const { db, storage } = setup(t);
  const jobs = new Jobs(storage.sql, 2);
  for (let id = 100; id <= 114; id++) {
    const project = id === 114 ? 3 : 2;
    const state = id === 112 ? "queued" : id === 113 ? "running" : id === 105 ? "failed" : "done";
    db.prepare("INSERT INTO events(id,project,agent,time,text) VALUES(?,?,'A',123,'Test')").run(id, project);
    db.prepare("INSERT INTO jobs(id,project,ref,kind,state,updated) VALUES(?,?,?,'image',?,?)")
      .run(id, project, "test" + id, state, id);
  }
  assert.equal(jobs.active().length, 2);
  assert.deepEqual({ ...jobs.totals() }, { done: 11, other: 1 });
  db.prepare("UPDATE jobs SET updated=200 WHERE id=100").run();
  const first = jobs.history();
  assert.equal(first.items.length, 10);
  assert.equal(first.more, true);
  assert.equal(first.items[0].id, 100);
  assert.ok(first.items.some(job => job.state === "failed"));
  const last = jobs.history(first.items.at(-1).id);
  assert.deepEqual(last.items.map(job => job.id), [102, 101]);
  assert.equal(last.more, false);
});

test("Alarme partagée · réessais bornés, pause durable et surveillance d’un autre projet", async t => {
  const { projects, db, alarm } = setup(t);
  await projects.activity(3, true);
  const watch = alarm();
  const state = {
    background: true, moveId: "unique", phase: "list", source: "bucket-demo",
    repo: "test/repo", nextAt: Date.now(), done: 0, total: 0,
  };
  db.exec("UPDATE projects SET bucket='bucket-demo' WHERE id=2");
  db.prepare("INSERT INTO git_moves VALUES(2,?,?)").run(state.source, JSON.stringify(state));
  const move = t.mock.method(projects, "move", async (id, data, check) => {
    check();
    throw Response.json({error:"Panne temporaire"}, {status:502});
  });
  const info = () => projects.info(2, true).move;
  for (const delay of [5000,15000,60000]) {
    await projects.advanceMove();
    await projects.schedule();
    assert.equal(info().retryAt, Date.now()+delay);
    assert.equal(alarm(), info().retryAt+1);
    await projects.advanceMove();
    t.mock.timers.tick(delay+1);
  }
  await projects.advanceMove();
  await projects.schedule();
  assert.equal(info().paused, true);
  assert.equal(info().issue, "Panne temporaire");
  assert.equal(info().retryAt, undefined);
  assert.equal(alarm(), watch);
  await projects.advanceMove();
  assert.equal(move.mock.callCount(), 4);
});

test("Veille commune · attente initiale, alerte unique, dix passages en cinq heures puis retour", async (t) => {
  const { projects, db, storage } = setup(t);
  const poll = async (role, available = true) => (await projects.watch(2, available, role)).json();
  const both = async (seconds) => {
    const b = await poll("B"), c = await poll("C");
    const info = projects.info(2, true);
    for (const [result, next] of [[b, info.watchNext], [c, info.twinNext]]) {
      assert.equal(result.pollSeconds, seconds);
      assert.equal(result.nextPollAt, Date.now() + seconds * 1000);
      assert.equal(result.nextPollAt, next);
      assert.equal(result.stop, false);
    }
    return [b, c];
  };
  for (const response of await both(180)) assert.equal(response.reminder, null);
  t.mock.timers.tick(180010);
  projects.expire();
  assert.equal(projects.info(2, true).twinLate, false);
  await projects.activity(2, true);
  await both(90);
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(90000);
    await both(90);
  }
  t.mock.timers.tick(idle - 540000 + 1);
  assert.equal((await poll("C", false)).reminder, null);
  const [muse, twin] = await both(1800);
  assert.equal(muse.reminder.incident, twin.reminder.incident);
  assert.equal(projects.remind(2, twin.reminder.incident, true).status, 200);
  assert.throws(() => projects.remind(2, muse.reminder.incident, true), (e) => e.status === 409);
  for (let i = 1; i <= 10; i++) {
    t.mock.timers.tick(1800000);
    if (i === 4) migrate(storage);
    projects.expire();
    const info = projects.info(2, true);
    assert.equal(info.watchLate || info.twinLate, false);
    for (const response of await both(i === 10 ? 180 : 1800)) assert.equal(response.reminder, null);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE project=2 AND text LIKE '%Sans nouvelles%'").get().n, 0);
  await projects.activity(2, true);
  for (const response of await both(90)) assert.equal(response.brain.status, "active");
  await projects.transition(2, "done", false);
  t.mock.timers.tick(idle + 1);
  for (const response of await both(180)) assert.equal(response.reminder, null);
});

test("Reprise avant cinq heures · l’échéance avance et une nouvelle interruption peut être signalée", async (t) => {
  const { projects, alarm } = setup(t);
  const poll = async () => (await projects.watch(2, true, "C")).json();
  await projects.activity(2, true);
  t.mock.timers.tick(idle + 1);
  const first = await poll();
  projects.remind(2, first.reminder.incident, true);
  assert.equal(first.pollSeconds, 1800);
  t.mock.timers.tick(1000);
  await projects.activity(2, true);
  assert.equal((await poll()).pollSeconds, 90);
  assert.equal(alarm(), Date.now() + 180001);
  t.mock.timers.tick(idle + 1);
  const second = await poll();
  assert.notEqual(second.reminder.incident, first.reminder.incident);
  assert.equal(second.pollSeconds, 1800);
  assert.throws(() => projects.remind(2, first.reminder.incident, true), (e) => e.status === 409);
  await projects.transition(2, "paused", true);
  assert.equal((await poll()).reminder, null);
});

test("La connexion initiale de Cerveau accélère la veille sans déclencher d’alerte avant le travail", async (t) => {
  const { projects } = setup(t);
  const poll = async () => (await projects.watch(2, true)).json();
  await projects.brainStart(2);
  assert.equal((await poll()).brain.status, "starting");
  assert.equal((await poll()).pollSeconds, 90);
  assert.equal(projects.info(2, true).session, null);
  assert.equal(projects.get(2).state, "ready");
  t.mock.timers.tick(idle + 1);
  assert.equal((await poll()).pollSeconds, 180);
  assert.equal((await poll()).reminder, null);
  await projects.activity(2, true);
  t.mock.timers.tick(idle + 1);
  assert.equal((await poll()).pollSeconds, 1800);
  await projects.brainStart(2);
  assert.equal((await poll()).pollSeconds, 90);
  assert.equal((await poll()).reminder, null);
});

test("Historique paginé par projet · dates identiques, reprise et réouverture via les paramètres", async (t) => {
  const { projects, db, storage } = setup(t);
  // Reprendre une tâche déjà enregistrée avant l’ajout de l’historique.
  db.prepare("INSERT INTO brain_work(project,task,next,updated) VALUES(2,'T0','N0',?)").run(Date.now());
  await projects.setWork(3, { task: "Autre", next: "Invisible" });
  await projects.setWork(3, { task: "Suite", next: "Livrer" });
  for (let i = 1; i <= 43; i++) {
    await projects.setWork(2, { task: "T" + i, next: "N" + i });
    await projects.setWork(2, { task: "T" + i, next: "Suite " + i });
  }
  migrate(storage);
  await projects.activity(2, true);
  const first = projects.workHistory(2);
  const second = projects.workHistory(2, first.before);
  const last = projects.workHistory(2, second.before);
  assert.equal(first.items.length, 20);
  assert.equal(last.before, null);
  assert.deepEqual([...first.items, ...second.items, ...last.items].map(r => r.task),
    Array.from({ length: 43 }, (_, i) => "T" + (42 - i)));
  assert.equal(first.items[0].next, "Suite 42");
  await projects.transition(2, "paused", true);
  const edit = () => projects.save({ title: "Lune", folder: "lune", mode: "auto", objective: "Projet" }, 2, () => {});
  await edit();
  assert.equal(projects.work(2).task, "T43");
  assert.deepEqual(projects.workHistory(2), first);
  await projects.activity(2, true);
  await projects.transition(2, "done", false);
  await edit();
  assert.equal(projects.work(2), null);
  assert.deepEqual(projects.workHistory(2).items, []);
  assert.equal(projects.workHistory(3).items[0].task, "Autre");
});

test("Réviser la suite seule conserve l’attente de production", async (t) => {
  const { projects, db } = setup(t);
  db.exec("INSERT INTO events(id,agent,time,text,project) VALUES (41,'A',123,'Vidéo',2); INSERT INTO jobs(id,project,ref,kind,state,updated) VALUES(41,2,'GEN1','video','running',123)");
  await projects.setWork(2, { task: "Montage", next: "Son", waitFor: [41] });
  await projects.setWork(2, { next: "Titres" });
  assert.deepEqual(projects.work(2).waitFor, [41]);
  assert.equal(projects.work(2).next, "Titres");
  await assert.rejects(projects.setWork(2, { next: "Autre", waitFor: [] }), e => e.status === 400);
  assert.deepEqual(projects.workHistory(2).items, []);
});
