import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { agentPrompt } from "../src/ui/prompt.js";

const help = execFileSync(process.execPath, ["ia.js", "--help"], { encoding: "utf8" });
const commands = help
  .trim()
  .replace(/^node ia\.js /, "")
  .split(" | ")
  .map((part) => part.split(" ")[0]);

for (const [agent, peer] of [
  ["A", "B"],
  ["B", "A"],
]) {
  test(
    "Le prompt de l’IA " +
      agent +
      " couvre les commandes du client sans inclure les données de connexion",
    () => {
      const prompt = agentPrompt(
        agent,
        "https://user:secret-test@salon.test:8443/path-test?token=token-test#hash-test",
      );
      assert.ok(prompt.startsWith("Tu es l’IA " + agent + " dans Échange IA."));
      assert.ok(prompt.includes('"agent":"' + agent + '" et "peer":"' + peer + '"'));
      assert.ok(prompt.includes("https://salon.test:8443/ia.js"));
      assert.doesNotMatch(prompt, /secret-test|path-test|token-test|hash-test|ADMIN_PASSWORD/);
      const examples = Array.from(prompt.matchAll(/^node ia\.js (\w+)/gm), (match) => match[1]);
      const excluded =
        agent === "A"
          ? ["missions", "veille", "vu", "relancer"]
          : ["contexte", "reprendre", "pause", "valider", "terminer", "notes", "note", "sauver"];
      assert.deepEqual(new Set(examples), new Set(commands.filter((cmd) => !excluded.includes(cmd))));
      assert.match(prompt, /dnd ou offline/);
      assert.match(prompt, /"agent":"admin"/);
      assert.match(prompt, /même batch/);
      assert.match(prompt, /GET \/api\/me/);
      assert.match(prompt, /POST \/api\/questions .*"images"/);
    },
  );
}

test("Chaque prompt identifie le projet, le rôle et la reprise appropriée", () => {
  const p = {
    id: 5,
    title: "Printemps",
    folder: "saison",
    objective: "Livrer deux vidéos",
    mode: "review",
    alias: "SECRET_ALIAS",
  };
  const [a, b] = ["A", "B"].map((id) => agentPrompt(id, "https://salon.test", p));
  for (const text of [a, b]) {
    assert.match(text, /Conversation n°5/);
    assert.match(text, /saison\//);
    assert.match(text, /Validation finale/);
    assert.match(text, /Livrer deux vidéos/);
    assert.doesNotMatch(text, /SECRET_ALIAS/);
  }
  assert.match(a, /REPRISE.md/);
  assert.match(a, /GET \/api\/context/);
  assert.doesNotMatch(b, /GET \/api\/context/);
  assert.doesNotMatch(a, /75 commandes|une heure/);
  assert.match(b, /90 secondes/);
  assert.match(b, /Nano Banana/);
  assert.ok(a.length > b.length);
});

test("La copie privée n’inclut que le token demandé, une seule fois", () => {
  const project = { id: 2, folder: "studio", title: "Film", objective: "Créer", mode: "auto" };
  for (const agent of ["A", "B"]) {
    const token = "ia_" + agent.toLowerCase().repeat(64);
    const plain = agentPrompt(agent, "https://salon.test", project);
    const full = agentPrompt(agent, "https://salon.test", project, token);
    assert.deepEqual(full.match(/ia_[0-9a-f]{64}/g), [token]);
    assert.ok(full.includes("ECHANGE_TOKEN=" + token));
    assert.ok(full.includes("ECHANGE_URL=https://salon.test"));
    assert.doesNotMatch(plain, /ia_[0-9a-f]{64}/);
  }
});
