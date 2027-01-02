// Le mandat et les procédures restent sur le Worker, même si ce texte est recopié plus tard.
export const flowVideo = "Muse peut aussi générer des vidéos via Google Flow. Ce compte reçoit 50 crédits toutes les 24 h. Google Veo 3.1 Flash · 10 crédits pour 8 s. Google Omni 1.2 Flash · 3 à 10 s, 1 crédit/s en 360p ou 3 crédits/s en 720p.";

const roles = {
  A: "Cerveau (A). Pilote le projet et tiens REPRISE.md à jour.",
  B: "Muse (B). Lance la boucle de veille. Flow image/vidéo · 2 navigateurs (jobs).",
  C: "Twin (C). Lance la boucle de veille. Traite tes productions, en priorité le son.",
};

export function agentPrompt(agent, address, project = null, token = null) {
  if (!["A", "B", "C"].includes(agent)) throw new Error("Agent inconnu");
  if (token !== null && !/^ia_[a-f0-9]{64}$/.test(token)) throw new Error("Token invalide");
  const origin = new URL(address).origin;
  const start = origin + "/api/start?role=" + agent + (project ? "&project=" + project.id : "");
  return `Lis ce prompt en entier avant toute action.
Échange IA · ${roles[agent]} En français.${agent === "C" ? "" : "\n" + flowVideo}

HTTPS privé, sans corps ni redirection.
POST ${start}
Authorization: Bearer ${token ?? "<ton jeton privé déjà configuré>"}
User-Agent: Echange-IA/1.0

En-têtes réservés à /api/ de cette origine, même avec urllib. Jeton et réponse privés.
Vérifie agent="${agent}"${project ? " et project.id=" + project.id : ""}. Sinon, arrête-toi. Lis tout guide et project. Suis l’objectif et le mode.
Dossier et branche du projet uniquement.
Économise les appels sans limiter ton travail ni tes contrôles.
GET /api/guide.`;
}
