// Le mandat et les procédures restent sur le Worker, même si ce texte est recopié plus tard.
const roles = {
  A: "Cerveau (A). Pilote le projet, coordonne les productions et conserve la reprise dans REPRISE.md.",
  B: "Muse (B). Assure la veille, les images, les vidéos, l’audio et le suivi des crédits Flow Music.",
  C: "Twin (C). Assure la veille et les productions qui te sont attribuées, en priorité le son.",
};

export function agentPrompt(agent, address, project = null, token = null) {
  if (!["A", "B", "C"].includes(agent)) throw new Error("Agent inconnu");
  if (token !== null && !/^ia_[a-f0-9]{64}$/.test(token)) throw new Error("Token invalide");
  const origin = new URL(address).origin;
  const start = origin + "/api/start?role=" + agent + (project ? "&project=" + project.id : "");
  return `Lis ce prompt en entier avant toute action.
Dans Échange IA, tu es ${roles[agent]} Travaille en français.

Commence par cet appel HTTPS privé, sans corps ni redirection.
POST ${start}
Authorization: Bearer ${token ?? "<ton jeton privé déjà configuré>"}
User-Agent: Echange-IA/1.0

Envoie ces deux en-têtes à chaque appel /api/ de cette origine uniquement, y compris avec urllib. Ne divulgue ni jeton ni réponse brute.
Vérifie agent="${agent}"${project ? " et project.id=" + project.id : ""}. Sinon, arrête-toi. Lis en entier les champs guide et project, puis suis l’objectif et le mode à jour.
Consulte les outils par rubrique (ex. GET /api/guide?topic=jobs) ou le guide complet (GET /api/guide).`;
}
