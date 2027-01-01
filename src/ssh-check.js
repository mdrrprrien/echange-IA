import { connect, fingerprint } from "edgeport/ssh";
import { keyRevision } from "./deploy.js";
import { stop, validName } from "./github-access.js";
import { unseal } from "./tokens.js";

// https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints
const githubHost = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";

// Vider les deux flux pour libérer la fenêtre SSH. Seul le début de l’annonce
// sert à reconnaître le protocole Git. Aucune référence distante n’est renvoyée.
async function prefix(stream) {
  const reader = stream.getReader();
  const head = new Uint8Array(1024);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder().decode(head.subarray(0, length));
      const part = value.subarray(0, head.length - length);
      head.set(part, length);
      length += part.length;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function testWrite(repo, pem, open = connect) {
  if (!validName(repo)) stop("Dépôt GitHub invalide.", 400);
  let session, timer, expired = false, foreignHost = false;
  const probe = async () => {
    session = await open({
      hostname: "ssh.github.com", port: 443, username: "git", timeoutMs: 8000,
      algorithms: { hostKey: ["ssh-ed25519"] },
      hostKey: {
        async verify(type, key) {
          foreignHost = type !== "ssh-ed25519" || await fingerprint(key) !== githubHost;
          return !foreignHost && !expired;
        },
      },
      privateKey: { pem },
    });
    if (expired) return session.close();
    const ch = await session.execStream("git-receive-pack '" + repo + ".git'");
    // Paquet de fin, liste de mises à jour vide. Aucun objet ni ref à écrire.
    const emptyPush = async () => {
      await ch.write("0000");
      await ch.eof();
    };
    const [out, err, exit] = await Promise.all([
      prefix(ch.stdout), prefix(ch.stderr), ch.exit, emptyPush(),
    ]);
    if (/write access|read.only|denied|not found|^.{4}ERR /i.test(err + out.slice(0, 8)))
      return { ssh: true, write: false, reason: "denied" };
    if (exit.code !== 0 || !/^[0-9a-f]{4}[0-9a-f]{40,64} (refs\/|capabilities\^|HEAD)/i.test(out))
      return { ssh: true, write: null, reason: "protocol" };
    return { ssh: true, write: true };
  };
  try {
    return await Promise.race([probe(), new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(Error("timeout")); }, 18000);
    })]);
  } catch (error) {
    // Ne jamais exposer au navigateur les exceptions du client ou la sortie distante.
    if (foreignHost) return { ssh: false, write: null, reason: "host" };
    if (expired) return { ssh: null, write: null, reason: "timeout" };
    if (session) return { ssh: true, write: null, reason: "protocol" };
    if (error?.methods || /authentication failed|private key/i.test(error?.message))
      return { ssh: false, write: false, reason: "auth" };
    return { ssh: null, write: null, reason: "network" };
  } finally {
    clearTimeout(timer);
    if (session) session.close().catch(() => {});
  }
}

export async function checkDeployKey(env, sql, data, check) {
  const { repo, revision } = data;
  if (!validName(repo) || !revision) stop("Enregistrez une clé SSH pour ce dépôt.", 400);
  const fresh = () => {
    check();
    if (keyRevision(sql, repo) !== revision) stop("Clé modifiée. Rouvrez les réglages.");
  };
  fresh();
  const { sealed } = sql.exec("SELECT sealed FROM github_deploy_keys WHERE repo=?", repo).one();
  const pem = await unseal(env, repo.toLowerCase(), "SSH:" + revision, sealed);
  fresh();
  const result = await testWrite(repo, pem);
  fresh();
  return result;
}
