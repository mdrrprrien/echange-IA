import { mediaType } from "./questions.js";

function reject(status = 415) {
  throw Response.json(
    { error: status === 415 ? "Format non reconnu pour l’aperçu." : "Lecture du média impossible." },
    { status },
  );
}

// Ne jamais servir du HTML, du SVG ou un type arbitraire fourni par l’expéditeur.
export function validate(type, bytes) {
  const b = new Uint8Array(bytes.buffer, bytes.byteOffset, Math.min(64, bytes.byteLength));
  const marker = String.fromCharCode(...b);
  const iso = marker.slice(4, 8) === "ftyp";
  switch (type) {
    case "image/png":
    case "image/jpeg":
    case "image/webp":
      return mediaType(b) === type;
    case "image/gif":
      return /^GIF8[79]a/.test(marker);
    case "image/avif":
      return iso && /avi[fs]/.test(marker.slice(8));
    case "image/bmp":
      return marker.startsWith("BM") && b.length >= 26;
    case "video/mp4":
    case "video/quicktime":
    case "audio/mp4":
      return iso || /^(moov|mdat|wide|free)$/.test(marker.slice(4, 8));
    case "video/webm":
    case "audio/webm":
      return b[0] === 26 && b[1] === 69 && b[2] === 223 && b[3] === 163;
    case "audio/mpeg":
      return marker.startsWith("ID3") || (b[0] === 255 && (b[1] & 224) === 224);
    case "audio/aac":
      return marker.startsWith("ID3") || (b[0] === 255 && (b[1] & 246) === 240);
    case "audio/wav":
      return /^(RIFF|RF64|RIFX)/.test(marker) && marker.slice(8, 12) === "WAVE";
    case "video/ogg":
    case "audio/ogg":
      return marker.startsWith("OggS");
    case "audio/flac":
      return marker.startsWith("fLaC");
    default:
      return false;
  }
}

function interval(range, size) {
  if (range === null) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (start <= end && start < size) return { start, end, header: `bytes ${start}-${end}/${size}` };
  }
  throw new Response(null, {
    status: 416,
    headers: { "Content-Range": "bytes */" + size, "Accept-Ranges": "bytes" },
  });
}

function inline(body, type, part) {
  const headers = { "Content-Type": type, "Content-Disposition": "inline", "Accept-Ranges": "bytes" };
  if (part) headers["Content-Range"] = part.header;
  return new Response(body, { status: part ? 206 : 200, headers });
}

export function previewLocal(data, type, range) {
  if (!validate(type, new Uint8Array(data))) reject();
  const part = interval(range, data.byteLength);
  return inline(part ? data.slice(part.start, part.end + 1) : data, type, part);
}

// Vérifier le début de l’objet même si le navigateur demande uniquement la fin.
// Le lecteur peut avancer dans une vidéo sans télécharger le fichier entier en mémoire.
export async function previewRemote(read, check, type, range) {
  const probe = await read({ Range: "bytes=0-63" });
  check();
  const match = /^bytes 0-(\d+)\/(\d+)$/.exec(probe.headers.get("Content-Range"));
  const size = probe.status === 206 ? Number(match?.[2]) : Number(probe.headers.get("Content-Length"));
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    (probe.status === 206 ? Number(match?.[1]) > 63 : size > 64)
  ) {
    await probe.body?.cancel();
    reject(502);
  }
  const first = await probe.arrayBuffer();
  check();
  if (first.byteLength !== Math.min(size, 64)) reject(502);
  if (!validate(type, new Uint8Array(first))) reject();
  const part = interval(range, size);
  if (first.byteLength === size)
    return inline(part ? first.slice(part.start, part.end + 1) : first, type, part);
  if (part && part.end < first.byteLength)
    return inline(first.slice(part.start, part.end + 1), type, part);
  const file = await read(part ? { Range: `bytes=${part.start}-${part.end}` } : {});
  check();
  const identity = probe.headers.get("ETag") || probe.headers.get("X-Bz-File-Id");
  const same = !identity || identity === (file.headers.get("ETag") || file.headers.get("X-Bz-File-Id"));
  // L’API B2 native peut retourner 200 quand la plage couvre l’objet entier.
  const full = !part || (part.start === 0 && part.end === size - 1);
  if (!same || (file.status === 206 ? file.headers.get("Content-Range") !== part?.header : !full)) {
    await file.body?.cancel();
    reject(502);
  }
  return inline(file.body, type, part);
}
