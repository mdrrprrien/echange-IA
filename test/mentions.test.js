import { test } from "node:test";
import assert from "node:assert/strict";
import { recipients, suggest } from "../src/ui/mentions.js";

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
