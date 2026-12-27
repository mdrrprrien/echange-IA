import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { seal, unseal } from "../src/tokens.js";

test("Chaque copie chiffrée est liée à sa conversation et à son rôle", async () => {
  const env = { TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("hex") };
  const token = "ia_" + randomBytes(32).toString("hex");
  const stored = await seal(env, 1, "A", token);
  assert.equal(Buffer.from(stored).includes(token), false);
  assert.notDeepEqual(await seal(env, 1, "A", token), stored);
  assert.equal(await unseal(env, 1, "A", stored), token);
  for (const [id, role] of [[1, "B"], [2, "A"]])
    await assert.rejects(unseal(env, id, role, stored), (e) => e.status === 503);
  await assert.rejects(seal({}, 1, "A", token), (e) => e.status === 503);
});
