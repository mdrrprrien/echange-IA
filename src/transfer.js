import { threshold } from "./lfs.js";
import { stop } from "./github-access.js";

// Le budget d'un lot réserve les appels de connexion et les actions Git LFS
// (deux lectures B2, batch, PUT, confirmation, pointeur et relecture).
const batchSize = 12, budget = 40;
export const cleanBatch = 10;
const MiB = 1024 * 1024;
const group = size => size >= threshold ? "lfs" : size >= MiB / 4 ? "blob" : "small";
const units = (count, bytes) => count + bytes / MiB;
const round = value => Math.max(1, Math.ceil(value / 1000));

// Initialiser aussi les transferts lancés avec une ancienne version du Worker.
// Une empreinte déjà enregistrée dispense de recopier, jamais de vérifier.
export function initializeTransfer(sql, id, state) {
  if (state.groups || state.phase === "list") return;
  if (state.phase === "verify")
    sql.exec("UPDATE git_versions SET checked=1 WHERE project=? AND seq<?", id, state.done);
  if (["upload", "verify", "tree"].includes(state.phase)) {
    state.phase = "transfer";
    state.done = 0;
  }
  state.groups = {};
  const past = state.phase !== "transfer";
  const rows = sql.exec(`SELECT CASE WHEN size>=? THEN 'lfs' WHEN size>=? THEN 'blob' ELSE 'small' END AS kind,
    count(*) AS n, sum(size) AS bytes,
    min(CASE WHEN checked=0 AND action='upload' AND path<>'' AND path NOT LIKE '%/' THEN seq END) AS firstFile,
    count(sha) AS copied, sum(CASE WHEN sha IS NOT NULL THEN size ELSE 0 END) AS copyBytes,
    sum(checked) AS verified, sum(size*checked) AS verifyBytes
    FROM git_versions WHERE project=? GROUP BY kind`, threshold, MiB / 4, id);
  for (const row of rows) {
    if (past) Object.assign(row, { copied: row.n, verified: row.n, copyBytes: row.bytes, verifyBytes: row.bytes });
    state.groups[row.kind] = row;
    if (!past) state.done += row.verified;
  }
}

function totals(state) {
  const values = { bytes: 0, copied: 0, verified: 0, copyBytes: 0, verifyBytes: 0 };
  for (const g of Object.values(state.groups ?? {}))
    for (const key of Object.keys(values)) values[key] += g[key];
  return values;
}

export function progress(state) {
  const { phase, done, total } = state;
  const counts = totals(state);
  const cleaned = phase === "clean" ? done : phase === "done" ? total : 0;
  // Deux opérations sur le contenu, puis clôture, contrôle de l'inventaire,
  // publication, nettoyage par version et dernier contrôle du préfixe vide.
  const finalSteps = { compare: 1, publish: 2, clean: 3 }[phase] ?? 0;
  const work = 2 * units(total, counts.bytes) + total + 4;
  const completed = units(counts.copied, counts.copyBytes) + units(counts.verified, counts.verifyBytes)
    + finalSteps + cleaned;
  const percent = phase === "done" ? 100 : !state.groups ? null : Math.min(99, Math.floor(100 * completed / work));
  return { phase, done, total, ...counts, cleaned, percent, etaSeconds: estimateMove(state),
    paused: !!state.paused, moveId: state.moveId ?? null };
}

export function estimateMove(state) {
  const { phase, total, done, timings = {}, groups } = state;
  if (phase === "done") return 0;
  if (!groups || phase === "list") return null;
  const mean = name => timings[name]?.ms / timings[name]?.count || 0;
  const setup = mean("setup") || mean("start");
  const page = mean("list") || setup;
  const delay = mean("gap");
  let remaining = 0;
  if (phase === "transfer") {
    let copy = 0, verify = 0, slots = 0;
    for (const g of Object.values(groups)) {
      const n = g.n - g.verified;
      if (!n || g.firstFile === null) continue;
      // Ne pas extrapoler le débit de petits fichiers à une vidéo non échantillonnée.
      if ((g.copied < g.n && !g.copyRate) || !g.verifyRate) return null;
      copy += units(g.n - g.copied, g.bytes - g.copyBytes) * (g.copyRate || 0);
      verify += units(n, g.bytes - g.verifyBytes) * g.verifyRate;
      slots += n * (g.kind === "lfs" ? 8 : 3);
    }
    const batches = Math.ceil(slots / 36);
    // Temps mural observé par rapport au cumul des opérations simultanées.
    remaining += Math.max(copy, verify) * (state.overlap ?? 1) + batches * (setup + delay);
  }
  if (phase === "transfer" || phase === "tree") remaining += 2 * page + delay;
  if (!["publish", "clean"].includes(phase)) {
    const pages = Math.max(1, (timings.list?.count || 1) - (timings.compare?.count || 0));
    remaining += pages * ((mean("compare") || page) + delay);
  }
  if (phase !== "clean") remaining += 2 * page + delay;
  const left = total - (phase === "clean" ? done : 0);
  // Avant le premier lot de nettoyage, prendre comme référence les trois
  // allers-retours d'une connexion et d'un inventaire, puis utiliser le coût réel.
  remaining += left * (mean("delete") || page * 0.75) +
    Math.ceil(left / cleanBatch) * (setup + delay) + page + delay;
  return remaining > 0 ? round(remaining) : null;
}

export function observe(state, name, ms) {
  const timing = ((state.timings ??= {})[name] ??= { ms: 0, count: 0 });
  timing.ms += Math.max(1, ms);
  timing.count++;
}

function sample(g, key, ms, size) {
  const rate = Math.max(1, ms) / units(1, size);
  g[key] = g[key] ? 0.7 * g[key] + 0.3 * rate : rate;
}

export async function transferBatch({ projects, id, state, b2, git, check, checkpoint, paused }) {
  const { sql, storage } = projects;
  const copy = [], verify = [];
  let available = budget;
  // Mesurer chaque catégorie dès le début, même si les vidéos arrivent
  // en fin d'inventaire. L'ordre des commits et du nettoyage reste celui de B2.
  const candidates = new Map();
  for (const g of Object.values(state.groups)) {
    if (g.verifyRate || g.firstFile == null) continue;
    const [f] = sql.exec("SELECT * FROM git_versions WHERE project=? AND seq=? AND checked=0", id, g.firstFile);
    if (f) candidates.set(f.seq, f);
  }
  for (const f of sql.exec("SELECT * FROM git_versions WHERE project=? AND checked=0 ORDER BY seq LIMIT ?", id, batchSize))
    candidates.set(f.seq, f);
  for (const f of candidates.values()) {
    if (copy.length + verify.length >= batchSize) break;
    const cost = f.size >= threshold ? 8 : 3;
    if (cost > available) continue;
    available -= cost;
    (f.sha ? verify : copy).push(f);
  }
  const active = { copying: 0, checking: 0 };
  projects.moveActivity.set(id, active);
  const start = Date.now(), running = new Set();
  let copyTime = 0, verifyTime = 0, error;
  async function upload(f) {
    const read = async () => {
      check();
      const response = await b2.readVersion(f.fileId);
      if (response.headers.get("x-bz-file-id") !== f.fileId) {
        await response.body?.cancel();
        stop("Version B2 inattendue. Déplacement interrompu.");
      }
      return response;
    };
    const source = await read();
    return git.upload(source.body, f.size, /^[a-f0-9]{40}$/.test(f.hash) ? f.hash : null, read,
      { deferVerification: true });
  }
  async function processFile(f, copying) {
    const started = Date.now();
    const file = f.action === "upload" && f.path && !f.path.endsWith("/");
    const result = copying && file ? await upload(f) : null;
    if (!copying && file) await git.verify(f);
    check();
    const elapsed = Math.max(1, Date.now() - started);
    const g = state.groups[group(f.size)];
    storage.transactionSync(() => {
      if (copying) {
        if (file) {
          f.sha = result.sha;
          f.oid = result.oid ?? null;
          sql.exec("UPDATE git_versions SET sha=?,oid=? WHERE project=? AND seq=?", f.sha, f.oid, id, f.seq);
          sample(g, "copyRate", elapsed, f.size);
          copyTime += elapsed;
          verify.push(f);
        }
        g.copied++;
        g.copyBytes += f.size;
      }
      if (!copying || !file) {
        if (file) {
          sample(g, "verifyRate", elapsed, f.size);
          verifyTime += elapsed;
        }
        sql.exec("UPDATE git_versions SET checked=1 WHERE project=? AND seq=?", id, f.seq);
        state.done++;
        g.verified++;
        g.verifyBytes += f.size;
      }
      checkpoint();
    });
  }
  function launch(queue, kind) {
    while (queue.length && active[kind] < 2) {
      active[kind]++;
      const task = processFile(queue.shift(), kind === "copying")
        .catch(e => { error ??= e; })
        .finally(() => { active[kind]--; running.delete(task); });
      running.add(task);
    }
  }
  try {
    do {
      check();
      if (error || paused()) break;
      launch(verify, "checking");
      launch(copy, "copying");
      if (running.size) await Promise.race(running);
    } while (running.size || verify.length || copy.length);
  } finally {
    // Conserver le verrou tant que les tâches déjà lancées écrivent encore leur état.
    await Promise.allSettled([...running]);
    projects.moveActivity.delete(id);
  }
  if (error) throw error;
  if (copyTime || verifyTime) {
    const ratio = Math.min(2, Math.max(0.5, (Date.now() - start) / Math.max(copyTime, verifyTime)));
    state.overlap = state.overlap ? 0.6 * state.overlap + 0.4 * ratio : ratio;
  }
  if (state.done === state.total) {
    const { verified } = sql.exec("SELECT count(*) AS verified FROM git_versions WHERE project=? AND checked=1", id).one();
    if (verified !== state.total) stop("Certaines versions nécessitent encore une vérification.");
    state.phase = state.commit ? "compare" : "tree";
    state.done = 0;
  }
}
