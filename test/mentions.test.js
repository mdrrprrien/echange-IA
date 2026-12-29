import { test } from "node:test";
import assert from "node:assert/strict";
import { fileLinks, forReader, recipients, suggest } from "../src/ui/mentions.js";

test("Les mentions complètes ignorent les e-mails et les faux préfixes", () => {
  assert.deepEqual(recipients("Bonjour @Muse, @TWIN ! (@cerveau)\n@utilisateur. @muse"), [
    "B",
    "C",
    "A",
    "admin",
  ]);
  assert.deepEqual(
    recipients("ami@muse.fr @twin.io @muse2 @muse_test @muse-é @cerveaux é@twin @foo"),
    [],
  );
});
test("Suggestions au curseur, adaptées à la conversation", () => {
  assert.deepEqual(suggest("@", 1, false).options, ["A", "B"]);
  assert.deepEqual(suggest("@", 1, true).options, ["A", "B", "C"]);
  assert.equal(suggest("test@", 5, true), null);
  assert.equal(suggest("@t", 2, false), null);
  assert.deepEqual(suggest("Un @MuSE, puis @twin", 6, true), { start: 3, end: 8, options: ["B"] });
});

test("Liens de fichiers intégrés au texte et mentions hors des liens", () => {
  const text = "@muse [prise @twin](b2:mix/@cerveau Été (2).wav) et [plan](file:12) @utilisateur";
  assert.deepEqual(recipients(text), ["B", "admin"]);
  assert.deepEqual([...fileLinks(text)].map(({ label, target }) => [label, target]), [
    ["prise @twin", "mix/@cerveau Été (2).wav"], ["plan", "12"],
  ]);
  assert.equal(forReader(text, "A"), text);
  assert.equal(forReader(text, "C"), "@muse prise @twin et [plan](file:12) @utilisateur");
  assert.deepEqual([...fileLinks("[test](javascript:alert(1)) et [site](https://exemple.fr)")], []);
});
