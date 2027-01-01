import { generateSSH } from "./ssh.js";
import { keyRevision, prepareKey, replaceKey } from "./deploy.js";
import { seal, unseal } from "./tokens.js";

export function stop(message, status = 409) {
  throw Response.json({ error: message }, { status });
}

export function validName(name) {
  return (
    typeof name === "string" &&
    name.length <= 160 &&
    /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(name) &&
    !/\/\.{1,2}$/.test(name)
  );
}

function fallback(env) {
  const name = env.GITHUB_REPOSITORY?.trim();
  return validName(name) && env.GITHUB_TOKEN?.trim() ? name : null;
}

// La dernière connexion enregistrée est le choix par défaut. Les dossiers
// existants et les transferts en cours désignent toujours leur dépôt initial.
export function defaultRepository(env, sql) {
  const [row] = sql.exec("SELECT repo FROM github_connections ORDER BY revision DESC LIMIT 1");
  return row?.repo ?? fallback(env);
}

export function repository(env, sql) {
  const repo = defaultRepository(env, sql);
  if (!repo) stop("Configurez GitHub dans Accès API.");
  return repo;
}

export function githubSettings(env, sql) {
  const rows = sql
    .exec("SELECT repo, revision FROM github_connections ORDER BY revision DESC")
    .toArray();
  const repositories = rows.map((row) => row.repo);
  const original = fallback(env);
  if (original && !repositories.some((name) => name.toLowerCase() === original.toLowerCase()))
    repositories.push(original);
  const keys = sql.exec("SELECT repo,revision,publicKey FROM github_deploy_keys ORDER BY repo").toArray();
  const sshRevisions = Object.fromEntries(keys.map(k => [k.repo.toLowerCase(), k.revision]));
  const issued = keys.filter(k => k.publicKey);
  const sshPublicKeys = Object.fromEntries(issued.map(k => [k.repo.toLowerCase(), k.publicKey]));
  return {
    ...(issued.length ? { sshPublicKeys } : {}),
    repo: repositories[0] ?? null, repositories,
    ...(keys.length ? { sshRevisions } : {}),
    revision: rows[0]?.revision ?? 0,
  };
}

async function savedToken(env, sql, repo) {
  const [row] = sql.exec("SELECT sealed FROM github_connections WHERE repo=?", repo);
  if (row?.sealed) return unseal(env, repo.toLowerCase(), "GitHub", row.sealed);
  if (fallback(env)?.toLowerCase() === repo.toLowerCase()) return env.GITHUB_TOKEN.trim();
  stop("Saisissez un jeton GitHub pour ce dépôt.");
}

async function open(repo, token, check) {
  async function api(route, method = "GET", data, options = {}) {
    check();
    const headers = {
      Authorization: "Bearer " + token,
      "User-Agent": "Echange-IA/1.0",
      Accept: options.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "Cache-Control": "no-cache",
    };
    if (options.range) headers.Range = options.range;
    if (data) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await fetch("https://api.github.com/repos/" + repo + route, {
        method,
        headers,
        body: data == null ? undefined : data instanceof ReadableStream ? data : JSON.stringify(data),
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(120000),
      });
    } catch {
      stop("GitHub inaccessible. Réessayez.", 502);
    }
    check();
    if (!response.ok) {
      await response.body?.cancel();
      if (options.optional && response.status === 404) return null;
      const status = response.status;
      if (!route && status === 404)
        stop(`Dépôt « ${repo} » introuvable ou inaccessible (404). Vérifiez le nom propriétaire/dépôt et l’accès du jeton du Worker à ce dépôt privé.`, 404);
      if (status === 401)
        stop("GitHub refuse le jeton du Worker (401). Vérifiez sa validité dans Accès API → Configurer GitHub.");
      if (route.startsWith("/git/ref/heads/") && status === 409)
        stop(`GitHub ne peut pas lire les branches de « ${repo} » (409). Si le dépôt est vide, créez un premier commit avec un README.`);
      if (route === "/git/refs" && status === 422)
        stop(`Création de la branche « ${data.ref.slice(11)} » refusée (422). Vérifiez si elle existe déjà et les règles de branche du dépôt.`);
      if (method !== "GET" && (status === 404 || status === 403)) {
        const operation = route === "/git/refs" ? "créer la branche « " + data.ref.slice(11) + " »"
          : route === "/git/trees" ? "enregistrer l’arborescence"
          : route === "/git/commits" ? "créer le commit"
          : route === "/git/blobs" ? "envoyer le fichier" : "mettre à jour la branche";
        stop(`Impossible de ${operation} dans « ${repo} » (${status}). Vérifiez le droit Contents → Read and write du jeton du Worker et les règles du dépôt.`, status === 404 ? 404 : 409);
      }
      if (status === 404)
        stop(`Objet Git introuvable dans « ${repo} » (404). Vérifiez l’accès en lecture du jeton du Worker et actualisez les fichiers.`, 404);
      stop(`GitHub a refusé la requête (${status}). Vérifiez les droits Contents et les quotas.`);
    }
    return options.raw ? response : response.json();
  }
  const meta = await api("");
  if (
    meta.private !== true ||
    meta.full_name?.toLowerCase() !== repo.toLowerCase() ||
    meta.archived ||
    !meta.default_branch
  )
    stop("Utilisez un dépôt GitHub privé, initialisé et non archivé.");

  return { api, meta, token };
}

export async function githubAccess(env, sql, repo, check) {
  if (!validName(repo)) stop("Nom de dépôt GitHub invalide.");
  return open(repo, await savedToken(env, sql, repo), check);
}

export async function configureGithub(env, sql, data, check) {
  const { action, revision } = data;
  const repo = typeof data.repo === "string" ? data.repo.trim() : "";
  const generate = action === "generate";
  if (!["test", "save", "generate"].includes(action) || !validName(repo))
    stop("Indiquez le dépôt au format propriétaire/dépôt.", 400);
  if (data.token !== undefined && typeof data.token !== "string") stop("Jeton GitHub invalide.", 400);
  const replacement = data.token?.trim();
  if (replacement && !/^[!-~]{1,1024}$/.test(replacement)) stop("Jeton GitHub invalide.", 400);
  const known = githubSettings(env, sql).repositories.some(name => name.toLowerCase() === repo.toLowerCase());
  if (generate && (data.deployKey || data.removeDeploy || (known && replacement)))
    stop("Séparez la génération de la modification des accès existants.", 400);
  if (data.deployKey && data.removeDeploy) stop("Choisissez entre retrait et remplacement.", 400);
  const fresh = () => {
    check();
    const changesKey = generate || data.deployKey || data.removeDeploy === true;
    if (action !== "test" && (revision !== githubSettings(env, sql).revision ||
        (changesKey && (data.deployRevision ?? null) !== keyRevision(sql, repo))))
      stop("La configuration GitHub a changé. Fermez puis rouvrez les réglages.");
    if (generate && data.deployRevision) {
      if (data.replace !== true) stop("Confirmez le remplacement de la clé SSH du dépôt.");
      if (sql.exec(`SELECT 1 FROM github_grants g JOIN git_moves m ON m.project=g.project
                    WHERE g.repo=? AND g.executor IS NOT NULL LIMIT 1`, repo).toArray().length)
        stop("Terminez d’abord le déplacement confié à une IA.");
    }
  };
  fresh();
  let key;
  if (generate) {
    const pair = await generateSSH();
    key = await prepareKey(env, repo, pair.privateKey);
    key.publicKey = pair.publicKey;
    // Un dépôt déjà enregistré conserve son jeton et sa position dans la liste.
    if (known) {
      fresh();
      replaceKey(sql, repo, key);
      return githubSettings(env, sql);
    }
  } else key = await prepareKey(env, repo, data.deployKey);
  const token = replacement || (await savedToken(env, sql, repo));
  const { api, meta } = await open(repo, token, fresh);
  if (meta.permissions?.push === false) stop("L’accès en écriture au dépôt GitHub est requis.");
  // Vérification sans aucune création de fichier, de commit ou de branche.
  const ref = await api(
    "/git/ref/heads/" + meta.default_branch.split("/").map(encodeURIComponent).join("/"),
    "GET", null, { optional: true },
  );
  if (!ref)
    stop(`Branche par défaut « ${meta.default_branch} » inaccessible dans « ${repo} » (404). Si le dépôt est vide, ajoutez un README. Sinon, vérifiez le droit Contents du jeton du Worker.`, 404);
  if (ref.ref !== "refs/heads/" + meta.default_branch || ref.object?.type !== "commit")
    stop("Initialisez le dépôt avec un premier commit, par exemple un README.");
  if (action === "test") return { ok: true };

  // Un champ vide conserve le secret existant, y compris un secret Cloudflare.
  const sealed = replacement ? await seal(env, repo.toLowerCase(), "GitHub", token) : null;
  fresh();
  sql.exec(
    `INSERT INTO github_connections(repo,sealed,revision) VALUES(?,?,?)
     ON CONFLICT(repo) DO UPDATE SET sealed=coalesce(excluded.sealed,github_connections.sealed),
     revision=excluded.revision`,
    repo,
    sealed,
    revision + 1,
  );
  if (data.removeDeploy === true) {
    sql.exec("DELETE FROM github_deploy_keys WHERE repo=?", repo);
    sql.exec("DELETE FROM github_grants WHERE repo=?", repo);
  } else replaceKey(sql, repo, key);
  return githubSettings(env, sql);
}
