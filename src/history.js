import { excerpt, fileLinks } from "./ui/mentions.js";
import { Questions } from "./questions.js";
import { relativePath } from "./storage.js";

function reject(status, error) {
  throw Response.json({ error }, { status });
}

// Une pièce locale est identifiée par son événement, un objet B2 par son
// chemin relatif. Un même objet cité plusieurs fois ne voyage qu'une fois.
function documents(row) {
  const files = [];
  if (row.name) files.push({ key: row.path ?? row.id, name: row.name, size: row.size });
  for (const link of fileLinks(row.text || "")) {
    if (link.kind === "b2") files.push({ key: link.target, name: link.target.split("/").at(-1) });
  }
  return files;
}

export function historyPage(sql, source, before) {
  const rows = sql
    .exec(
      `SELECT id,agent,time,text,batch,name,size,path,attachments FROM events
     WHERE project=? AND id<? ORDER BY id DESC LIMIT 101`,
      source,
      before ?? Number.MAX_SAFE_INTEGER,
    )
    .toArray();
  const next = rows.length > 100 ? rows[99].id : null;
  const items = rows.slice(0, 100).map((row) => ({
    id: row.id,
    message: row.batch ?? row.id,
    agent: row.agent,
    time: row.time,
    text: excerpt({ ...row, attachments: JSON.parse(row.attachments) }),
    files: documents(row),
  }));
  return Response.json({ items, next });
}

export function planHistory(sql, source, history) {
  const filesOnly = history?.through === null;
  if ((!filesOnly && !Number.isSafeInteger(history?.through)) || !Array.isArray(history?.files))
    reject(400, "Indiquez le dernier message et les fichiers à reprendre.");
  const extra = history.bucketFiles ?? [];
  if (!Array.isArray(extra)) reject(400, "Sélection B2 invalide.");
  if (extra.length && !sql.exec("SELECT bucket FROM projects WHERE id=?", source).one().bucket)
    reject(409, "Le projet ouvert ne possède pas de bucket B2.");
  // Les objets hors du fil doivent être choisis explicitement. copyObject
  // vérifie leur existence sous la racine source avant chaque transfert.
  const paths = new Set(extra.map(relativePath));
  const pending = new Set(history.files);
  const local = [];
  let end = 0,
    bytes = 0;
  if (filesOnly) {
    for (const row of sql.exec(
      `SELECT id,size FROM events WHERE project=? AND name IS NOT NULL AND path IS NULL
       AND id IN (SELECT value FROM json_each(?)) ORDER BY id`,
      source,
      JSON.stringify([...pending]),
    )) {
      if (!pending.delete(row.id)) continue;
      local.push(row.id);
      bytes += 512 + row.size;
    }
  } else {
    const [cut] = sql.exec(
      "SELECT id,batch FROM events WHERE project=? AND id=?",
      source,
      history.through,
    );
    if (!cut) reject(404, "Message introuvable dans le projet ouvert.");
    // Une sélection au milieu d’un envoi groupé inclut tout l’envoi.
    end =
      cut.batch === null
        ? cut.id
        : sql
            .exec("SELECT max(id) AS last FROM events WHERE project=? AND batch=?", source, cut.batch)
            .one().last;
    const encoder = new TextEncoder();
    for (const row of sql.exec(
      "SELECT id,name,size,path,text,attachments,reply FROM events WHERE project=? AND id<=? ORDER BY id",
      source,
      end,
    )) {
      bytes +=
        512 + encoder.encode((row.text || "") + (row.attachments || "") + (row.reply || "")).length;
      for (const file of documents(row)) {
        if (!pending.delete(file.key)) continue;
        if (typeof file.key === "string") paths.add(relativePath(file.key));
        else {
          local.push(file.key);
          bytes += row.size;
        }
      }
    }
  }
  if (pending.size) reject(400, "Fichier absent de la partie sélectionnée de cette conversation.");
  if (sql.exec("SELECT bytes FROM usage WHERE id=1").one().bytes + bytes > 256 * 1024 * 1024)
    reject(507, "Quota du salon insuffisant. Désélectionnez des pièces locales.");
  if (filesOnly && !local.length && !paths.size) reject(400, "Sélectionnez au moins un fichier.");
  return { source, end, local, remote: [...paths], filesOnly };
}

function copyLocal(sql, id, oldId) {
  const insert = sql.exec("INSERT INTO files(id,data) SELECT ?,data FROM files WHERE id=?", id, oldId);
  if (!insert.rowsWritten) reject(409, "Pièce locale introuvable. Désélectionnez-la et réessayez.");
}

function rewrite(text, files, paths) {
  if (!text) return text;
  let result = "",
    start = 0;
  for (const { index, value, kind, target, label } of fileLinks(text)) {
    result += text.slice(start, index);
    const ref = kind === "file" ? files.get(Number(target)) : paths.has(target) && target;
    result += ref ? "[" + label + "](" + kind + ":" + ref + ")" : label + " (fichier non copié)";
    start = index + value.length;
  }
  return result + text.slice(start);
}

// Appel synchrone dans la transaction de création. Les identifiants de ce
// salon sont globaux : reconstruire les liens, citations et lots dans l’ordre.
export function copyHistory(storage, project, plan) {
  const sql = storage.sql;
  const { source, end } = plan;
  const local = new Set(plan.local),
    paths = new Set(plan.remote);
  const ids = new Map(),
    files = new Map();
  const questions = new Questions(storage, source);
  const encoder = new TextEncoder();
  let cost = 0,
    after = 0;
  // Les pièces locales restent téléchargeables dans Fichiers, sans reprendre
  // le texte, les mentions ou les consignes des messages d’origine.
  if (plan.filesOnly) {
    for (const oldId of local) {
      const { id, size } = sql
        .exec(
          `INSERT INTO events(project,agent,time,name,size,imported)
         SELECT ?,agent,time,name,size,1 FROM events
         WHERE project=? AND id=? AND name IS NOT NULL AND path IS NULL RETURNING id,size`,
          project,
          source,
          oldId,
        )
        .one();
      copyLocal(sql, id, oldId);
      cost += 512 + size;
    }
    after = end;
  }
  while (after < end) {
    const rows = sql
      .exec(
        `SELECT id,agent,time,text,name,size,path,batch,mentions,question,notice,reply,attachments,reactions
       FROM events WHERE project=? AND id>? AND id<=? ORDER BY id LIMIT 100`,
        source,
        after,
        end,
      )
      .toArray();
    if (!rows.length) reject(409, "L’historique a changé. Rouvrez la création du projet.");
    questions.addPreviews(rows);
    for (const row of rows) {
      after = row.id;
      const keep = row.name && (row.path ? paths.has(row.path) : local.has(row.id));
      const child = row.batch && row.id !== row.batch;
      if (child && !keep) continue;
      const reply = JSON.parse(row.reply);
      const citation =
        reply && ids.has(reply.id) ? JSON.stringify({ ...reply, id: ids.get(reply.id) }) : null;
      const refs = [...(JSON.parse(row.attachments) ?? []), ...(row.questionFiles ?? [])];
      const selected = refs
        .filter((f) => files.has(f.fileId))
        .map((f) => ({ ...f, fileId: files.get(f.fileId) }));
      const attachments = selected.length ? JSON.stringify(selected) : null;
      let text = rewrite(row.text, files, paths);
      if (row.question && text) {
        text = text.replace(/\(#(\d+)\)/g, (_, n) =>
          files.has(+n) ? "(#" + files.get(+n) + ")" : "(fichier non copié)",
        );
      }
      if (!text && !keep && !attachments && !child) text = "Pièce jointe non copiée";
      const name = keep ? row.name : null;
      const path = keep ? row.path : null;
      const { id } = sql
        .exec(
          `INSERT INTO events(project,agent,time,text,name,size,path,batch,mentions,notice,reply,attachments,reactions,imported)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1) RETURNING id`,
          project,
          row.agent,
          row.time,
          text,
          name,
          keep ? row.size : null,
          path,
          child ? ids.get(row.batch) : null,
          row.mentions,
          row.notice,
          citation,
          attachments,
          row.reactions,
        )
        .one();
      ids.set(row.id, id);
      if (row.batch === row.id) sql.exec("UPDATE events SET batch=? WHERE id=?", id, id);
      if (keep) {
        files.set(row.id, id);
        if (!path) {
          copyLocal(sql, id, row.id);
          cost += row.size;
        }
      }
      // Conserver la confidentialité vis-à-vis de Twin sans alimenter le solde courant.
      if (row.agent === "B")
        sql.exec(
          `INSERT INTO flow_credits(event,project,reason,remaining,job)
         SELECT ?,?,reason,remaining,NULL FROM flow_credits WHERE event=? AND project=?`,
          id,
          project,
          row.id,
          source,
        );
      cost +=
        512 + encoder.encode([text, name, path, citation, attachments, row.reactions].join("")).length;
    }
  }
  const [reserved] = sql.exec(
    "UPDATE usage SET bytes=bytes+? WHERE id=1 AND bytes+?<=? RETURNING id",
    cost,
    cost,
    256 * 1024 * 1024,
  );
  if (!reserved) reject(507, "Quota du salon insuffisant pour la copie.");
}
