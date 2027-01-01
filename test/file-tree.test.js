import test from "node:test";
import assert from "node:assert/strict";
import {
  bucketInventory,
  fileKeys,
  folderView,
  setChecked,
  sortFiles,
  toggleFiles,
} from "../src/ui/file-tree.js";

const files = [
  { key: "Son/Prises/Été 10.wav", name: "Été 10.wav", edited: 100 },
  { key: "Son/Prises/ete 2.wav", name: "ete 2.wav", edited: 300 },
  { key: "Son/Notes.txt", name: "Notes.txt", edited: 200 },
  { key: "Sons/Autre.wav", name: "Autre.wav", edited: 50 },
  { key: "Affiche.png", name: "Affiche.png", edited: 150 },
  { key: 42, name: "Local.pdf", edited: 400 },
  { key: "Divers.txt", name: "Divers.txt" },
  { key: "Fin.txt", name: "Fin.txt", edited: null },
];

test("Tri naturel des noms et des dates, fichiers sans date en dernier", () => {
  const names = (order) => sortFiles([...files], order).map((f) => f.name);
  assert.deepEqual(names("az").slice(3, 5), ["ete 2.wav", "Été 10.wav"]);
  const reverse = names("za");
  assert.ok(reverse.indexOf("Été 10.wav") < reverse.indexOf("ete 2.wav"));
  assert.deepEqual(names("newest"), [
    "Local.pdf",
    "ete 2.wav",
    "Notes.txt",
    "Affiche.png",
    "Été 10.wav",
    "Autre.wav",
    "Divers.txt",
    "Fin.txt",
  ]);
  assert.deepEqual(names("oldest"), [
    "Autre.wav",
    "Été 10.wav",
    "Affiche.png",
    "Notes.txt",
    "ete 2.wav",
    "Local.pdf",
    "Divers.txt",
    "Fin.txt",
  ]);
});

test("Navigation, recherche accentuée dans le sous-arbre et sélection partielle", () => {
  const root = folderView(files, "", "", "newest");
  const son = root[0],
    sons = root[1];
  assert.equal(son.name, "Son");
  assert.equal(son.edited, 300);
  assert.equal(sons.name, "Sons");
  assert.equal(folderView(files, "", "", "oldest")[0].name, "Sons");
  const children = folderView(files, "Son", "", "az");
  assert.deepEqual(
    children.map((f) => f.name),
    ["Prises", "Notes.txt"],
  );
  assert.deepEqual(
    folderView(files, "Son", "ETE", "az").map((f) => f.name),
    ["ete 2.wav", "Été 10.wav"],
  );
  assert.deepEqual(folderView(files, "Son", "Autre", "az"), []);
  const selected = new Set();
  const box = {};
  toggleFiles(fileKeys(son), selected, true);
  assert.equal(selected.size, 3);
  setChecked(box, fileKeys(son), selected);
  assert.equal(box.checked, true);
  toggleFiles(["Son/Prises/Été 10.wav"], selected, false);
  setChecked(box, fileKeys(son), selected);
  assert.equal(box.checked, false);
  assert.equal(box.indeterminate, true);
  toggleFiles(fileKeys(children[0]), selected, false);
  toggleFiles([42], selected, true);
  assert.deepEqual([...selected], ["Son/Notes.txt", 42]);
  setChecked(box, fileKeys(sons), selected);
  assert.equal(box.indeterminate, false);
  assert.equal(box.checked, false);
});

test("Inventaire B2 paginé, sans marqueurs de dossier", async () => {
  const cursors = [];
  const all = await bucketInventory(
    async (url) => {
      const params = new URL(url, "https://worker.test/").searchParams;
      assert.equal(params.get("dir"), "");
      assert.equal(params.get("recursive"), "1");
      cursors.push(params.get("cursor"));
      return cursors.length === 1
        ? { items: [{ path: "A/z.txt", edited: 50 }, { path: "Vide/" }], next: "A/a.txt" }
        : {
            items: [
              { path: "A/a.txt", edited: 100 },
              { path: "A/z.txt", edited: 50 },
            ],
            next: null,
          };
    },
    () => true,
  );
  assert.deepEqual(cursors, [null, "A/a.txt"]);
  assert.deepEqual(
    folderView(all, "A", "", "newest").map((f) => f.key),
    ["A/a.txt", "A/z.txt"],
  );
  assert.deepEqual(
    folderView(all, "", "", "az").map((f) => f.name),
    ["A"],
  );
  await assert.rejects(
    bucketInventory(
      async () => ({ items: [], next: "x" }),
      () => true,
    ),
    /Pagination/,
  );
  const gone = await bucketInventory(
    async () => {
      throw Error("Ne doit pas charger");
    },
    () => false,
  );
  assert.equal(gone, null);
});

test("Sources unifiées · un seul dossier, un seul chemin et deux versions à choisir", async () => {
  const calls = [];
  const files = await bucketInventory(async url => {
    const params = new URL(url,"https://worker.test/").searchParams;
    calls.push(params.get("source"));
    assert.equal(params.get("refresh"),"1");
    return {items:[{path:"docs/brief.md",edited:calls.length}],next:null};
  },()=>true,null,"both",true);
  assert.deepEqual(calls,["github","b2"]);
  assert.equal(files.length,1);
  assert.equal(files[0].versions.length,2);
  assert.equal(files[0].source,undefined);
  assert.deepEqual(folderView(files,"","","az")[0].sources,["github","b2"]);
  assert.deepEqual(folderView(files,"docs","","az")[0].versions.map(v=>v.edited),[1,2]);
});
