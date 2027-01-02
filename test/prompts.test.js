import { test } from "node:test";
import assert from "node:assert/strict";
import { agentGuide } from "../src/guide.js";
import { agentPrompt } from "../src/ui/prompt.js";

const project = {
  id: 5,
  title: "Printemps",
  folder: "saison",
  objective: "Livrer deux vidéos",
  mode: "review",
  alias: "SECRET_ALIAS",
  bucket: "SECRET_BUCKET",
  applicationKey: "SECRET_KEY",
};
const address = "https://user:secret-test@salon.test:8443/path-test?token=token-test#hash-test";
for (const agent of ["A", "B", "C"]) {
  test("Démarrage HTTP de " + agent + " sans prérequis locaux et avec le seul token fourni", () => {
    const token = "ia_" + agent.toLowerCase().repeat(64);
    const plain = agentPrompt(agent, address, project);
    const full = agentPrompt(agent, address, project, token);
    assert.deepEqual(full.match(/ia_[0-9a-f]{64}/g), [token]);
    assert.ok(
      full.includes(
        "POST https://salon.test:8443/api/start?role=" +
          agent +
          "&project=5\nAuthorization: Bearer " +
          token,
      ),
    );
    assert.doesNotMatch(plain, /ia_[0-9a-f]{64}/);
    for (const prompt of [plain, full]) {
      assert.ok(prompt.startsWith("Lis ce prompt en entier avant toute action"));
      assert.ok(prompt.length < 900);
      assert.match(prompt, /sans limiter ton travail ni tes contrôles/);
      assert.match(prompt, /^User-Agent: Echange-IA\/1\.0$/m);
      assert.ok(prompt.includes("GET /api/guide"));
      assert.ok(prompt.includes("project.id=5"));
      assert.doesNotMatch(prompt, /Livrer deux vidéos|Printemps|saison|POST \/api\/jobs|attachments/);
      assert.doesNotMatch(
        prompt,
        /Node\.js|ia\.js|ECHANGE_TOKEN|ECHANGE_URL|secret-test|path-test|token-test|hash-test|ADMIN_PASSWORD|SECRET_/,
      );
    }
    assert.equal(agentPrompt(agent, address, { ...project, objective: "x".repeat(12000) }), plain);
    const guide = agentGuide(agent, project);
    const intro = agentGuide(agent, project, "start");
    assert.ok(guide.startsWith(intro));
    assert.ok(intro.includes("User-Agent: Echange-IA/1.0"));
    assert.ok(agentGuide(agent, project, "errors").includes("1010"));
    assert.ok(intro.length < 2500);
    assert.match(intro, /sans te fixer de quota/);
    assert.match(guide, /en arrière-plan/);
    assert.ok(intro.includes("GET /api/project quand l’objectif change"));
    assert.doesNotMatch(guide, /SECRET_|Livrer deux vidéos|ia_[a-f0-9]{64}/);
    assert.ok(!intro.includes("POST /api/questions {"));
    assert.ok(guide.includes(agentGuide(agent, project, "questions")));
    assert.equal(agentGuide(agent, project, "__proto__"), null);
    if (agent === "A") assert.match(intro, /Validation finale/);
    else {
      assert.match(full, /Lance la boucle de veille/);
      assert.match(intro, /boucle persistante/);
      const watch = agentGuide(agent, project, "watch");
      for (const word of ["3 minutes", "90 secondes", "30 minutes", "5 heures", "pollSeconds",
        "nextPollAt", "POST /api/remind", "sent=true", "409", "node ia.js veille"])
        assert.ok(watch.includes(word), word);
    }
    for (const word of ["POST /api/seen", "replyTo", "POST /api/reactions", "answer.attachments", "attachments", "fileId", "label"])
      assert.ok(guide.includes(word), word);
    assert.ok(guide.includes("[libellé](file:42)"));
    assert.equal(guide.includes("(b2:"), agent === "A");
    assert.match(guide, /"agent":"admin"/);
    assert.match(guide, /même batch/);
    for (const word of ["@muse", "@twin", "@cerveau", "@utilisateur", "mentioned", "final:true"])
      assert.ok(guide.includes(word));
    assert.match(guide, /POST \/api\/questions .*@utilisateur/);
    assert.match(guide, /dnd ou offline/);
    for (const path of ["project", "events", "messages", "files", "status", "questions", "jobs"])
      assert.ok(guide.includes("/api/" + path));
    assert.match(guide, /POST \/api\/questions .*"images"/);
  });
}
test("Cerveau reprend ses notes et travaille pendant les générations", () => {
  const a = agentGuide("A", project);
  assert.match(a, /saison\//);
  assert.match(a, /REPRISE.md/);
  assert.match(a, /GET \/api\/context/);
  assert.match(a, /GET \/api\/bucket/);
  assert.match(a, /native.authorizationToken/);
  assert.match(a, /Pendant la génération/);
  assert.match(a, /chaque nouvelle tâche via POST \/api\/work/);
  assert.match(a, /POST \/api\/work \{"next":/);
  assert.match(a, /POST \/api\/jobs .*"kind":"video"/);
  assert.doesNotMatch(a, /75 commandes|une heure/);
  assert.ok(a.length > agentGuide("B", project).length);
});
test("Muse garde la veille sans recevoir de chemin, de procédure B2 ou d’accès aux notes", () => {
  const b = agentGuide("B", project);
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
  const c = agentGuide("C", project);
  assert.doesNotMatch(
    c,
    /saison\/|\/api\/(context|storage|bucket|notes|state)|authorizationToken|Nano Banana/,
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
  const brain = agentGuide("A", project);
  assert.match(brain, /twinEnabled/);
  assert.match(brain, /"assignee":"C","kind":"song"/);
});

test("Les guides de Muse et Cerveau couvrent les crédits Google Flow Music", () => {
  const b = agentGuide("B", project);
  const a = agentGuide("A", project);
  for (const text of [
    "Google Flow Music",
    "POST /api/flow-credits",
    '"reason":"start"',
    '"reason":"generation"',
    "remaining:null",
    "À chaque fin de génération audio",
    "MP3",
  ])
    assert.ok(b.includes(text));
  assert.match(a, /GET \/api\/flow-credits/);
  assert.match(a, /"assignee":"B","kind":"instrumental"/);
  assert.doesNotMatch(a, /Ne délègue jamais le son/);
  assert.doesNotMatch(agentGuide("C", project), /flow-credits/);
});

test("Les prompts et guides de Cerveau et Muse distinguent Google Flow vidéo de Flow Music", () => {
  for (const role of ["A", "B"]) {
    for (const text of [
      agentPrompt(role, address, project),
      agentPrompt(role, address, project, "ia_" + "a".repeat(64)),
      agentGuide(role, project, "start"),
      agentGuide(role, project, "jobs"),
    ]) {
      assert.match(text, /Muse peut aussi générer des vidéos via Google Flow/);
      assert.match(text, /50 crédits toutes les 24 h/);
      assert.match(text, /Google Veo 3\.1 Flash .*10 crédits pour 8 s/);
      assert.match(text, /Google Omni 1\.2 Flash .*3 à 10 s, 1 crédit\/s en 360p ou 3 crédits\/s en 720p/);
    }
  }
  const muse = agentGuide("B", project, "jobs");
  assert.match(muse, /Muse Video ou Google Flow/);
  assert.match(muse, /Réserve videoRemaining au relevé de démarrage/);
  const start = agentGuide("B", project, "start");
  assert.match(start, /flowCreditCheck.*watch\.jobs vide/);
  assert.match(start, /Google Flow \(vidéo\) et Google Flow Music/);
  const credits = agentGuide("B", project, "credits");
  assert.match(credits, /"remaining":M,"videoRemaining":V/);
  assert.match(credits, /ni quand la file se vide/);
  for (const text of [agentPrompt("C", address, project), agentGuide("C", project)])
    assert.doesNotMatch(text, /Google Flow|50 crédits toutes les 24 h/);
});

test("Muse sépare la saisie et la collecte Google Flow dans deux navigateurs", () => {
  const prompt = agentPrompt("B", address, project);
  assert.match(prompt, /Flow image\/vidéo · 2 navigateurs/);
  assert.match(agentGuide("B", project, "start"), /deux navigateurs décrits dans jobs/);
  const jobs = agentGuide("B", project, "jobs");
  for (const phrase of [
    "un seul navigateur de génération", "format téléphone", "ordinateur dans le cloud",
    "prompts un par un", "sans attendre la fin du rendu précédent",
    "nombre total d’images", "nombre total de vidéos", "dans le désordre",
    "télécharge les fichiers un par un", "chaque original à Muse", "livre-le à @cerveau",
    "deux onglets", "une seule boucle de veille",
  ]) assert.ok(jobs.includes(phrase), phrase);
  assert.doesNotMatch(agentGuide("C", project), /Navigateur 2|Google Flow/);
});

test("Cerveau et Muse distinguent les références et les rendus attendus", () => {
  for (const role of ["A", "B"]) {
    const guide = agentGuide(role, project, "jobs");
    assert.match(guide, /nano-banana-2\.1.*nano-banana-3.*14 images/);
    assert.match(guide, /veo-3\.1-lite.*3 images/);
    assert.match(guide, /omni-1\.2-flash.*10 images/);
  }
  assert.match(agentGuide("A", project, "jobs"), /"images":\[\{"fileId":12/);
  for (const role of ["B", "C"])
    assert.match(agentGuide(role, project, "jobs"), /job\.images.*GET \/api\/files\/ID.*dans l’ordre indiqué/);
});
