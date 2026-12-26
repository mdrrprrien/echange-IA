import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Projects, migrate, idle } from "../src/projects.js";
import { relativePath, connectB2, remote } from "../src/storage.js";

test("Le silence est mesuré par projet et la relance de Muse est unique", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE agents (id TEXT, hash BLOB); CREATE TABLE events(id INTEGER,agent TEXT,time INTEGER,text TEXT,name TEXT,size INTEGER); CREATE TABLE questions(id INTEGER,agent TEXT,answered INTEGER);",
  );
  let alarm;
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
    await projects.save({ folder: name, title: name, mode: "auto", objective: "Test" });
  const start = Date.now();
  await projects.activity(2, true);
  assert.equal(alarm, start + 600001);
  t.mock.timers.tick(100000);
  await projects.activity(3, true);
  t.mock.timers.tick(idle - 100000);
  assert.equal((await projects.watch(2, true).json()).reminder, null);
  t.mock.timers.tick(1);
  projects.expire();
  await projects.schedule();
  assert.equal(alarm, start + 100000 + 600001);
  assert.equal(projects.get(3).alert, null);
  assert.equal((await projects.watch(2, false).json()).reminder, null);
  const { reminder } = await projects.watch(2, true).json();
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
  assert.equal((await projects.watch(2, true).json()).reminder, null);
  await projects.activity(2, true);
  assert.equal(projects.get(2).alert, null);
  await projects.transition(3, "paused", true);
  t.mock.timers.tick(idle + 1);
  projects.expire();
  assert.equal(projects.get(3).alert, null);
  assert.throws(
    () => projects.remind(2, start, true),
    (e) => e.status === 409,
  );
  await projects.transition(2, "done", false);
  assert.equal(alarm, null);
});

test("B2 refuse tout chemin ambigu et toute clé non limitée au préfixe", async (t) => {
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
        files: [{ fileName: "ailleurs/doc" }, { fileName: "clip/medias/image.png", contentLength: 8 }],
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
});
