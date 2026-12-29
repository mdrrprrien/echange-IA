import { test } from "node:test";
import assert from "node:assert/strict";
import { agentPrompt } from "../src/ui/prompt.js";

const project = {
  id: 5, title: "Printemps", folder: "saison", objective: "Livrer deux vidéos", mode: "review",
  alias: "SECRET_ALIAS", bucket: "SECRET_BUCKET", applicationKey: "SECRET_KEY",
};
const address = "https://user:secret-test@salon.test:8443/path-test?token=token-test#hash-test";
for (const agent of ["A","B","C"]) {
  test("Démarrage HTTP de " + agent + " sans prérequis locaux et avec le seul token fourni", () => {
    const token = "ia_" + agent.toLowerCase().repeat(64);
    const plain = agentPrompt(agent, address, project);
    const full = agentPrompt(agent, address, project, token);
    assert.deepEqual(full.match(/ia_[0-9a-f]{64}/g), [token]);
    assert.ok(full.includes("POST https://salon.test:8443/api/start?role=" + agent +
      "&project=5\nAuthorization: Bearer " + token));
    assert.doesNotMatch(plain, /ia_[0-9a-f]{64}/);
    for (const prompt of [plain, full]) {
      assert.ok(prompt.startsWith("Lis ce prompt en entier avant toute action"));
      assert.ok(prompt.includes("GET /api/project quand l’objectif change"));
      assert.doesNotMatch(prompt, /Node\.js|ia\.js|ECHANGE_TOKEN|ECHANGE_URL|secret-test|path-test|token-test|hash-test|ADMIN_PASSWORD|SECRET_/);
      for (const word of ["POST /api/seen", "attachments", "fileId", "label"])
        assert.ok(prompt.includes(word), word);
      assert.ok(prompt.includes("[libellé](file:42)"));
      assert.equal(prompt.includes("(b2:"), agent === "A");
      assert.match(prompt, /Conversation n°5/);
      assert.match(prompt, /Validation finale/);
      assert.match(prompt, /Livrer deux vidéos/);
      assert.match(prompt, /"agent":"admin"/);
      assert.match(prompt, /même batch/);
      for (const word of ["@muse", "@twin", "@cerveau", "@utilisateur", "mentioned", "final:true"])
        assert.ok(prompt.includes(word));
      assert.match(prompt, /POST \/api\/questions .*@utilisateur/);
      assert.match(prompt, /dnd ou offline/);
      for (const path of ["project", "events", "messages", "files", "status", "questions", "jobs"])
        assert.ok(prompt.includes("/api/" + path));
      assert.match(prompt, /POST \/api\/questions .*"images"/);
    }
  });
}
test("Cerveau reprend ses notes et travaille pendant les générations", () => {
  const a = agentPrompt("A", address, project);
  assert.match(a, /saison\//);
  assert.match(a, /REPRISE.md/);
  assert.match(a, /GET \/api\/context/);
  assert.match(a, /GET \/api\/bucket/);
  assert.match(a, /native.authorizationToken/);
  assert.match(a, /Pendant la génération/);
  assert.match(a, /POST \/api\/jobs .*"kind":"video"/);
  assert.doesNotMatch(a, /75 commandes|une heure/);
  assert.ok(a.length > agentPrompt("B", address, project).length);
});
test("Muse garde la veille sans recevoir de chemin, de procédure B2 ou d’accès aux notes", () => {
  const b = agentPrompt("B", address, project);
  assert.doesNotMatch(b, /saison\/|\/api\/(context|storage|bucket|notes|state)|authorizationToken/);
  assert.match(b, /90 secondes/);
  assert.match(b, /stop vaut true/);
  assert.match(b, /brain\.disconnectedSeconds/);
  assert.match(b, /brain\.silentSeconds/);
  assert.match(b, /Nano Banana/);
  assert.match(b, /POST \/api\/files/);
  for (const path of ["watch", "seen", "remind"]) assert.ok(b.includes("/api/" + path));
});
test("Twin utilise les outils désignés, la veille et uniquement ses propres missions", () => {
  const c = agentPrompt("C", address, project);
  assert.doesNotMatch(
    c,
    /saison\/|\/api\/(context|storage|bucket|notes|state|remind)|authorizationToken|Nano Banana/,
  );
  for (const text of [
    "ElevenLabs",
    "Eleven Music",
    "Gemini Omni 1.2 Flash",
    "GPT Image 2.5 Sunburst",
    "song",
    "instrumental",
    "WAV",
    "90 secondes",
    'assignee="C"',
  ])
    assert.ok(c.includes(text));
  const brain = agentPrompt("A", address, project);
  assert.match(brain, /twinEnabled/);
  assert.match(brain, /"assignee":"C","kind":"song"/);
});

test("Les prompts de Muse et Cerveau couvrent les crédits Google Flow Music", () => {
  const b = agentPrompt("B", address, project);
  const a = agentPrompt("A", address, project);
  for (const text of ["Google Flow Music", "POST /api/flow-credits", '"reason":"start"', '"reason":"generation"', "remaining:null", "À chaque fin de génération audio", "MP3"])
    assert.ok(b.includes(text));
  assert.match(a, /GET \/api\/flow-credits/);
  assert.match(a, /"assignee":"B","kind":"instrumental"/);
  assert.doesNotMatch(a, /Ne délègue jamais le son/);
  assert.doesNotMatch(agentPrompt("C", address, project), /flow-credits/);
});
