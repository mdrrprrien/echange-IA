import { github, gitPath, connectGit } from "./github.js";
import { stop } from "./github-access.js";
import { connectB2, relativePath, remote, uploadFile } from "./storage.js";

// Seuls le chemin relatif et l’emplacement sont indexés. Pas de contenu distant
// dans SQLite. Une actualisation interrompue laisse le dernier index intact.
export function migrateLocations(sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS hybrid(project INTEGER PRIMARY KEY,repo TEXT,rule TEXT,custom TEXT,origin TEXT,request INTEGER);
    CREATE TABLE IF NOT EXISTS route_limits(project INTEGER PRIMARY KEY,largeMiB INTEGER);
    CREATE TABLE IF NOT EXISTS split_files(project INTEGER,path TEXT,count INTEGER,PRIMARY KEY(project,path));
    CREATE TABLE IF NOT EXISTS assembly_claims(project INTEGER,path TEXT,agent TEXT,lease TEXT,expires INTEGER,PRIMARY KEY(project,path));
    CREATE TABLE IF NOT EXISTS bucket_access(project INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS file_sources(event INTEGER PRIMARY KEY,source TEXT);
    CREATE TABLE IF NOT EXISTS locations(project INTEGER,source TEXT,path TEXT,PRIMARY KEY(project,source,path));
    CREATE TABLE IF NOT EXISTS inventory_state(project INTEGER,source TEXT,ready INTEGER,scan TEXT,cursor TEXT,
      PRIMARY KEY(project,source));
    CREATE TABLE IF NOT EXISTS inventory_scan(project INTEGER,source TEXT,path TEXT,PRIMARY KEY(project,source,path));
  `);
}

export function hybrid(sql, id) {
  return sql.exec("SELECT * FROM hybrid LEFT JOIN route_limits USING(project) WHERE project=?", id).toArray()[0];
}
export function stores(p, mixed) {
  return mixed ? ["github", "b2"] : !p.bucket ? [] : github(p.bucket) ? ["github"] : ["b2"];
}
export function destination(mixed, path) {
  if (mixed.rule === "custom") {
    for (const line of mixed.custom.split("\n")) {
      const match = /^(github|b2)\s*:\s*(.+)$/i.exec(line.trim());
      if (!match) continue;
      for (const token of match[2].split(",").map(s => s.trim()).filter(Boolean)) {
        if (token === "*" || (token.startsWith("*.") ? path.toLowerCase().endsWith(token.slice(1).toLowerCase())
          : token.endsWith("/") ? path.startsWith(token) : path === token)) return match[1].toLowerCase();
      }
    }
  }
  return /^(muse|twin|livrables?|exports?|deliverables?|rendus?|medias?|médias?|renders?|dist)\//i.test(path) ||
    /\.(mp4|mov|webm|mkv|avi|mp3|wav|flac|ogg|m4a|aac|gif|png|jpe?g|webp|avif|psd|blend|zip|7z|tar|gz|pdf|glb|gltf)$/i.test(path)
    ? "b2" : "github";
}

export class Locations {
  constructor(projects) {
    this.projects = projects;
    this.sql = projects.sql;
    this.recent = new Map();
    this.sorting = new Set();
  }
  source(p, requested, path, write = false, size = 0) {
    const mixed = hybrid(this.sql, p.id);
    const allowed = stores(p, mixed);
    if (!allowed.length) stop("Aucun stockage distant lié à ce projet.");
    if (requested != null) {
      if (!allowed.includes(requested)) stop("Ce stockage est désactivé pour ce projet.", 403);
      return requested;
    }
    if (!mixed) return allowed[0];
    if (!path) stop("Précisez source=github ou source=b2.", 400);
    const rows = this.sql.exec("SELECT source FROM locations WHERE project=? AND path=?", p.id, path).toArray();
    if (rows.length === 1) return rows[0].source;
    if (rows.length > 1) stop("Deux versions existent. Choisissez GitHub ou Backblaze B2.");
    if (write && mixed.largeMiB && size > mixed.largeMiB * 1048576) return "b2";
    return write ? destination(mixed, path) : mixed.origin ?? destination(mixed, path);
  }
  config(p, source) {
    this.source(p, source);
    if (source === "github") return { ...p, sql: this.sql, bucket: "github:" +
      (hybrid(this.sql, p.id)?.repo ?? p.bucket.slice(7)) };
    return this.projects.connection(p);
  }
  mark(id, source, path, meta = {}) {
    relativePath(path);
    this.sql.exec("INSERT OR IGNORE INTO locations VALUES(?,?,?)", id, source, path);
    this.sql.exec("INSERT OR IGNORE INTO inventory_scan SELECT project,source,? FROM inventory_state WHERE project=? AND source=? AND scan IS NOT NULL", path, id, source);
    this.remember(id, source, path, meta);
  }
  remember(id, source, path, { size, edited }) {
    if (this.recent.size >= 5000) this.recent.delete(this.recent.keys().next().value);
    this.recent.set([id,source,path].join("/"), {size, edited});
  }
  async list(id, url, check) {
    const p = this.projects.get(id), query = url.searchParams;
    const source = this.source(p, query.get("source"));
    const cursor = query.get("cursor") || "";
    const [state] = this.sql.exec("SELECT * FROM inventory_state WHERE project=? AND source=?", id, source);
    if (state?.ready && query.get("refresh") !== "1" && !cursor.startsWith("scan:")) {
      const rows = this.sql.exec("SELECT path FROM locations WHERE project=? AND source=? AND path>? ORDER BY path LIMIT 1001",
        id, source, cursor ? relativePath(cursor.startsWith("index:") ? cursor.slice(6) : cursor) : "").toArray();
      const items = rows.slice(0,1000).map(({path}) => ({path, source, ...this.recent.get([id,source,path].join("/"))}));
      return Response.json({ items, next: rows.length > 1000 ? "index:" + items.at(-1).path : null, cached: true });
    }
    const scan = cursor ? cursor.slice(5) : crypto.randomUUID();
    if (cursor && (!cursor.startsWith("scan:") || scan !== state?.scan)) stop("Inventaire remplacé. Actualisez les fichiers.");
    if (!cursor) {
      this.sql.exec("DELETE FROM inventory_scan WHERE project=? AND source=?", id, source);
      this.sql.exec("INSERT INTO inventory_state VALUES(?,?,0,?,NULL) ON CONFLICT(project,source) DO UPDATE SET scan=excluded.scan,cursor=NULL", id, source, scan);
    }
    const config = await this.config(p, source);
    const page = new URL("https://worker.local/admin/storage?dir=&recursive=1");
    if (cursor) page.searchParams.set("cursor", state.cursor);
    if (source === "github") config.dates = new Map(this.sql.exec("SELECT path,edited FROM git_dates WHERE project=?",id).toArray().map(f=>[f.path,f.edited]));
    const result = await (await remote(this.projects.env, config, new Request(page), page, check)).json();
    check();
    const next = result.next ? crypto.randomUUID() : null;
    this.projects.storage.transactionSync(() => {
      if (!this.sql.exec("SELECT 1 FROM inventory_state WHERE project=? AND source=? AND scan=?",id,source,scan).toArray().length)
        stop("Inventaire remplacé. Actualisez les fichiers.");
      this.source(this.projects.get(id),source);
      for (const file of result.items) {
        relativePath(file.path);
        this.sql.exec("INSERT OR IGNORE INTO inventory_scan VALUES(?,?,?)", id, source, file.path);
        this.remember(id,source,file.path,file);
      }
      if (!next) {
        this.sql.exec("DELETE FROM locations WHERE project=? AND source=?", id,source);
        this.sql.exec("INSERT INTO locations SELECT * FROM inventory_scan WHERE project=? AND source=?", id,source);
        this.sql.exec("DELETE FROM inventory_scan WHERE project=? AND source=?", id,source);
      }
      this.sql.exec("UPDATE inventory_state SET ready=CASE WHEN ? IS NULL THEN 1 ELSE ready END, scan=?,cursor=? WHERE project=? AND source=?",next,next,result.next ?? null,id,source);
    });
    return Response.json({items: result.items.map(f => ({...f,source})), next:next && "scan:"+next, cached:false});
  }
  async details(id, url, check) {
    const p = this.projects.get(id), path = relativePath(url.searchParams.get("path"));
    const source = this.source(p, url.searchParams.get("source"), path);
    const config = await this.config(p, source);
    let meta;
    if (source === "github") {
      const git = await connectGit(this.projects.env, config, check);
      const file = (await git.snapshot(await git.head())).files.get(gitPath(path));
      if (!file) stop("Fichier absent de la branche.",404);
      const [saved] = this.sql.exec("SELECT edited FROM git_dates WHERE project=? AND path=?", id,path);
      const modified = await git.modified(path);
      meta = {size:file.size, edited: modified ?? saved?.edited ?? null};
    } else {
      const file = await (await connectB2(this.projects.env, config)).stat(path);
      if (!file) stop("Fichier absent du dossier B2.",404);
      meta = {size:file.contentLength,edited:file.edited};
    }
    check();
    this.remember(id,source,path,meta);
    return Response.json({source,path,...meta});
  }
  async sort(id, data, authenticate) {
    const { projects, sql } = this;
    const mixed = hybrid(sql,id);
    const check = () => {
      authenticate();
      if (!data.event || !mixed || mixed.request !== data.event || hybrid(sql,id)?.request !== data.event)
        stop("Demande de tri absente ou retirée.",403);
    };
    check();
    if (this.sorting.has(id) || projects.movingProject(id) || projects.writers.has(id))
      stop("Une autre opération est en cours.");
    if (data.action === "finish") {
      sql.exec("UPDATE hybrid SET request=NULL WHERE project=?",id);
      projects.notice(id,"folder","Cerveau a terminé le tri des fichiers.");
      return Response.json({done:true});
    }
    const p = projects.get(id), path = gitPath(relativePath(data.path));
    const from = this.source(p,data.from,path), to = this.source(p,data.to,path);
    if (!data.from || !data.to || from === to) stop("Indiquez deux stockages distincts.",400);
    this.sorting.add(id);
    try {
      const b2 = await connectB2(projects.env, await this.config(p,"b2"));
      const git = await connectGit(projects.env, await this.config(p,"github"),check);
      const current = await git.snapshot(await git.head());
      const file = current.files.get(path), object = await b2.stat(path);
      check();
      if (file && object) stop("Deux versions existent déjà. Aucun écrasement automatique.");
      if (from === "b2" ? !object : !file) stop("Fichier source introuvable.",404);
      if (from === "b2") {
        for (const key of current.files.keys())
          if (key.startsWith(path+"/") || path.startsWith(key+"/")) stop("Conflit de chemin dans la branche.");
        const read = () => b2.readVersion(object.fileId);
        const uploaded = await git.upload((await read()).body,object.contentLength,
          /^[a-f0-9]{40}$/.test(object.contentSha1) ? object.contentSha1 : null,read);
        const entry = {path,...uploaded};
        const commit = await git.build([entry],current.commit,current.tree,
          [...current.files.values(),entry],current.hasAttributes);
        await git.publish(commit,current.commit);
        this.mark(id,to,path,{size:entry.size,edited:Date.now()});
        sql.exec("INSERT OR REPLACE INTO git_dates VALUES(?,?,?)",id,path,Date.now());
        const saved = (await git.snapshot(commit)).files.get(path);
        if (!saved || saved.sha !== entry.sha || saved.size !== entry.size || saved.oid !== entry.oid)
          stop("Copie GitHub non confirmée. Source conservée.");
        await git.verify(saved);
        if (await git.head() !== commit || (await b2.stat(path))?.fileId !== object.fileId)
          stop("Fichier modifié pendant le tri. Les deux copies sont conservées.");
        check();
        // Le marqueur masque toutes les anciennes versions sans effacer l’historique.
        const marker = await b2.call("hide_file",{fileName:b2.prefix+path});
        if (marker.action !== "hide" || marker.fileName !== b2.prefix+path) stop("Masquage B2 non confirmé.");
      } else {
        const response = await git.read(file);
        check();
        const saved = await uploadFile(b2.call,check,b2.prefix,path,response.body,file.size,null,true);
        this.mark(id,to,path,{size:file.size,edited:Date.now()});
        const confirmed = await b2.stat(path);
        if (!saved.fileId || confirmed?.fileId !== saved.fileId || confirmed.contentLength !== file.size ||
            confirmed.contentSha1 !== saved.contentSha1) stop("Copie B2 non confirmée. Source conservée.");
        current.files.delete(path);
        const commit = await git.build([{path,remove:true}],current.commit,current.tree,
          [...current.files.values()],current.hasAttributes,file);
        if ((await b2.stat(path))?.fileId !== saved.fileId) stop("La copie B2 a changé. Source conservée.");
        await git.publish(commit,current.commit);
        sql.exec("DELETE FROM git_dates WHERE project=? AND path=?",id,path);
        sql.exec("DELETE FROM split_files WHERE project=? AND path=?",id,path);
      }
      projects.storage.transactionSync(() => {
        for (const table of ["locations","inventory_scan"])
          sql.exec("DELETE FROM "+table+" WHERE project=? AND source=? AND path=?",id,from,path);
        sql.exec("INSERT OR REPLACE INTO file_sources SELECT id,? FROM events WHERE project=? AND path=?",to,id,path);
        sql.exec("UPDATE inventory_state SET scan=NULL,cursor=NULL WHERE project=?",id);
      });
      return Response.json({path,from,to});
    } finally {
      this.sorting.delete(id);
    }
  }
}
