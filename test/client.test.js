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
