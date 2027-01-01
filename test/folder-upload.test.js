import test from "node:test";
import assert from "node:assert/strict";
import { folderPlan, collectFolder } from "../src/ui/folder-upload.js";

const entry = (relative, size = 1) => ({ relative, file: { name: relative.split("/").at(-1), size } });
test("Dossier · garde la racine, les sous-dossiers, les homonymes et les fichiers vides", () => {
  const paths = ["Photos/été/1.png", "Photos/mai/1.png", "Photos/.keep"];
  const { files } = folderPlan(
    paths.map((p) => entry(p, 0)),
    "Sortie/Album",
    "b2",
  );
  assert.deepEqual(
    files.map((f) => f.path),
    paths.map((p) => "Sortie/Album/" + p).sort(),
  );
});
test("Dossier · refuse les chemins ambigus, les échappements et les doublons avant l’envoi", () => {
  for (const bad of [
    "f",
    "/f",
    "A//f",
    "A/../f",
    "A/./f",
    "A/a\\b",
    "A/a%2Fb",
    "A/ f",
    "A/" + "é".repeat(425),
  ])
    assert.throws(() => folderPlan([entry(bad)], "", "github"));
  const f = entry("A/foo");
  assert.throws(() => folderPlan([f], "../Docs", "b2"));
  assert.throws(() => folderPlan([f, f], "", "github"));
  assert.throws(() => folderPlan([{ ...f, relative: "A/other" }], "", "b2"));
  assert.throws(() => folderPlan([entry("B/file", 2_000_000_001)], "", "github"));
  assert.throws(() => folderPlan([], "", "github"));
});
test("Dossier · explique les chemins réservés à Git quand GitHub est une destination possible", () => {
  const docs = [
    "A/.git/config",
    "A/.gitattributes",
    "A/.lfsconfig",
    ".github/workflows/test.yml",
    "A/.gitignore",
  ].map((p) => entry(p));
  for (const target of ["github", "both"]) {
    const { files, excluded } = folderPlan(docs, "", target);
    assert.deepEqual(
      files.map((f) => f.path),
      ["A/.gitignore"],
    );
    assert.deepEqual(
      excluded,
      docs.slice(0, 4).map((f) => f.relative),
    );
  }
  assert.equal(folderPlan(docs, "", "b2").files.length, 5);
});
test("Dossier · le glisser-déposer lit chaque page des grands répertoires et descend à tous les niveaux", async () => {
  const file = (name) => ({ name, isFile: true, file: (ok) => ok({ name, size: 0 }) });
  const dir = (name, ...pages) => ({
    name,
    isDirectory: true,
    createReader: () => ({ readEntries: (ok) => ok(pages.shift() || []) }),
  });
  const files = Array.from({ length: 105 }, (_, i) => file(i + ".jpg"));
  const entries = await collectFolder([
    dir(
      "A",
      [dir("B", [dir("C", files.slice(0, 100), files.slice(100))]), dir("vide")],
      [file("racine.txt")],
    ),
    dir("D", [file("racine.txt")]),
  ]);
  assert.equal(entries.length, 107);
  assert.equal(entries[104].relative, "A/B/C/104.jpg");
  assert.equal(entries[105].relative, "A/racine.txt");
  assert.equal(entries[106].relative, "D/racine.txt");
  await assert.rejects(collectFolder([file("f")]));
  await assert.rejects(
    collectFolder([dir("A", [{ name: "x", isFile: true, file: (_, fail) => fail(Error("lecture")) }])]),
    /lecture/,
  );
});
