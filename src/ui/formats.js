// Même liste pour les lecteurs du tableau de bord et les réponses du Worker.
const formats = new Map(
  Object.entries({
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    jfif: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    avif: "image/avif",
    bmp: "image/bmp",
    mp4: "video/mp4",
    m4v: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    ogv: "video/ogg",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    aac: "audio/aac",
    oga: "audio/ogg",
    ogg: "audio/ogg",
    opus: "audio/ogg",
    flac: "audio/flac",
    weba: "audio/webm",
  }),
);
export function previewType(name) {
  const match = /\.([a-z0-9]+)$/i.exec(name);
  return match && formats.get(match[1].toLowerCase());
}

// Contrat commun entre la file de production et le suivi dans le tableau de bord.
export const jobKinds = Object.freeze({
  image: "Image",
  video: "Vidéo",
  audio: "Son",
  voice: "Voix",
  sfx: "Bruitage",
  music: "Musique",
  song: "Chanson",
  instrumental: "Instrumental",
});
export const mediaFamily = (kind) => (["image", "video"].includes(kind) ? kind : "audio");
