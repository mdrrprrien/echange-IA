import { seal, unseal } from "./tokens.js";
function stop(error, status = 409) {
  throw Response.json({ error }, { status });
}

// Le compte du Worker et les accès SSH des agents ont des secrets et des usages distincts.
export function migrateDeploy(sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS github_deploy_keys(
      repo TEXT PRIMARY KEY COLLATE NOCASE, revision TEXT NOT NULL, sealed BLOB NOT NULL, publicKey TEXT
    );
    CREATE TABLE IF NOT EXISTS github_grants(
      project INTEGER PRIMARY KEY, repo TEXT COLLATE NOCASE NOT NULL, revision TEXT NOT NULL,
      source TEXT, executor TEXT, requestId INTEGER
    );
  `);
  if (!sql.exec("PRAGMA table_info(github_deploy_keys)").toArray().some(row => row.name === "publicKey"))
    sql.exec("ALTER TABLE github_deploy_keys ADD COLUMN publicKey TEXT");
}

export function keyRevision(sql, repo) {
  return repo ? sql.exec("SELECT revision FROM github_deploy_keys WHERE repo=?", repo).toArray()[0]?.revision ?? null : null;
}

// Contrôle du conteneur uniquement. La permission d’écriture est vérifiée par GitHub au push.
function privateKey(text) {
  const key = typeof text === "string" ? text.trim().replace(/\r\n?/g, "\n") : "";
  const parts = /^-----BEGIN ((?:OPENSSH |RSA |EC )?PRIVATE KEY)-----\n([a-zA-Z0-9+\/=\n]+)\n-----END \1-----$/.exec(key);
  let raw;
  try {
    if (parts && key.length <= 16384) raw = atob(parts[2]);
  } catch { /* erreur générique sans exposer de clé */ }
  if (!raw || raw.length < 48)
    stop("Collez la clé privée SSH complète, sans phrase secrète. Une clé publique ou un jeton GitHub ne convient pas.", 400);
  if (parts[1] === "OPENSSH PRIVATE KEY") {
    if (!raw.startsWith("openssh-key-v1\0\0\0\0\x04none\0\0\0\x04none") || raw.length < 120)
      stop("Clé OpenSSH invalide ou protégée par une phrase secrète.", 400);
  } else if (raw.charCodeAt(0) !== 48) stop("Format de clé privée invalide.", 400);
  return key + "\n";
}

export async function prepareKey(env, repo, text) {
  if (text == null || text === "") return null;
  const revision = crypto.randomUUID();
  const sealed = await seal(env, repo.toLowerCase(), "SSH:" + revision, privateKey(text));
  return { revision, sealed };
}

export function replaceKey(sql, repo, key) {
  if (!key) return;
  sql.exec("INSERT OR REPLACE INTO github_deploy_keys(repo,revision,sealed,publicKey) VALUES(?,?,?,?)",
    repo, key.revision, key.sealed, key.publicKey ?? null);
  // Aucun projet ne reçoit automatiquement une nouvelle clé.
  sql.exec("DELETE FROM github_grants WHERE repo=?", repo);
}

export function currentGrant(sql, id) {
  return sql.exec(`SELECT g.repo,g.source,g.executor,g.requestId,g.revision FROM github_grants g
    JOIN github_deploy_keys k ON k.repo=g.repo AND k.revision=g.revision WHERE g.project=?`, id).toArray()[0];
}

export function grantKey(sql, p, revision, executor = null, requestId = null) {
  sql.exec("INSERT OR REPLACE INTO github_grants(project,repo,revision,source,executor,requestId) VALUES(?,?,?,?,?,?)",
    p.id, p.githubRepo, revision, executor ? p.bucket : null, executor, requestId);
}

export function requireKey(sql, project) {
  if (!project.bucket?.startsWith("github:")) return;
  const grant = currentGrant(sql, project.id);
  if (!grant || grant.repo.toLowerCase() !== project.bucket.slice(7).toLowerCase())
    stop("Configurez la clé SSH d’écriture des IA pour ce projet GitHub avant l’envoi.");
}

export async function readKey(env, sql, id, repo, branch, check) {
  const [key] = sql.exec("SELECT revision,sealed FROM github_deploy_keys WHERE repo=?", repo);
  if (!key) stop("Clé SSH absente.");
  const text = await unseal(env, repo.toLowerCase(), "SSH:" + key.revision, key.sealed);
  check();
  if (currentGrant(sql, id)?.revision !== key.revision) stop("Accès SSH modifié.", 403);
  return { repo, branch, remote: "git@github.com:" + repo + ".git", privateKey: text };
}
