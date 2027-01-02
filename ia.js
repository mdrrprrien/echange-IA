#!/usr/bin/env node
// Les imports dynamiques fonctionnent aussi quand le fichier téléchargé
// est exécuté seul, hors d’un projet configuré en modules ES.
async function main() {
  const { createHash } = await import("node:crypto");
  const { basename, join } = await import("node:path");
  const { readFile, stat, writeFile, lstat, realpath } = await import("node:fs/promises");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const [cmd, value, target, ...rest] = process.argv.slice(2);
  const { ECHANGE_URL, ECHANGE_TOKEN } = process.env;
  if (!cmd || cmd === "--help") {
    console.log(
      'node ia.js moi | lire [après_id] | suivre [après_id] | dire "texte" | repondre numéro "texte" [fichier_id…] | reagir numéro like|love|laugh|wow|question|retirer | final "bilan" | envoyer fichier [numéro_message] | recevoir id destination | regrouper id | statut | demander "question" | choix "question" option1 option2 … | comparer "question" id1 id2 … | joindre "question" id "titre" … | variantes "question" id1 "titre 1" id2 "titre 2" … | questions | reponse id | attendre id | projet | contexte | reprendre | pause | valider | terminer | notes | note nom.md | sauver fichier.md | missions | veille | vu id | relancer incident | travail ["tâche" "suite" [id…]] | suite "nouvelle suite" | progression id pourcentage|- "étape" | credits [start|generation solde|indisponible [id]] | productions [id] | commander ref image|video|audio|voice|sfx|music|song|instrumental [--twin|--muse] [--modele modèle --images 12,13,14] "brief" | prendre id | livrer id fichier_id | echec id "motif" | annuler id | dossier [curseur] | deposer fichier [chemin] | retirer chemin destination',
    );
    return;
  }
  if (!ECHANGE_URL || !ECHANGE_TOKEN) throw Error("Définissez ECHANGE_URL et ECHANGE_TOKEN.");
  const url = new URL(ECHANGE_URL);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw Error("Utilisez HTTPS.");
  async function call(path, body, headers = {}) {
    const res = await fetch(new URL("/api/" + path, url.origin), {
      method: body === undefined ? "GET" : "POST",
      body,
      headers: { ...headers, Authorization: "Bearer " + ECHANGE_TOKEN, "User-Agent": "Echange-IA/1.0" },
      redirect: "error",
      signal: AbortSignal.timeout(/^(storage|files|github\/assemble)/.test(path) ? 900000 : 30000),
    });
    if (!res.ok) {
      const body = await res.text();
      let message = res.statusText;
      if (res.status === 403 && /error code:\s*1010\b/i.test(body)) {
        message = "Cloudflare 1010. Vérifiez que le client ou son proxy transmet User-Agent: Echange-IA/1.0 au Worker.";
      } else {
        try {
          const details = JSON.parse(body);
          if (typeof details?.error === "string") message = details.error;
        } catch {
          // Ne pas afficher une page de blocage ou une réponse brute du proxy.
        }
      }
      throw Object.assign(Error(res.status + " " + message), { status: res.status });
    }
    return res;
  }
  const print = (data) => console.log(JSON.stringify(data));
  const get = async (path) => (await call(path)).json();
  const post = async (path, data) =>
    (await call(path, JSON.stringify(data), { "Content-Type": "application/json" })).json();
  if (cmd === "regrouper" && /^[1-9]\d*$/.test(value)) {
    const event = Number(value);
    const action = (operation, data = {}) =>
      post("github/assemble", { event, action: operation, ...data });
    const plan = await action("claim");
    if (plan.status !== "claimed") return print(plan);
    const { lease } = plan;
    const { mkdtemp, mkdir, rename, rm } = await import("node:fs/promises");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { pipeline } = await import("node:stream/promises");
    const { createWriteStream } = await import("node:fs");
    let dir,
      success = false;
    try {
      if (basename(await realpath(".")) !== plan.folder || plan.branch !== "projet-" + plan.folder)
        throw Error("Lancez le client à la racine du dossier " + plan.folder + ".");
      dir = await mkdtemp(join(process.cwd(), ".assemblage-"));
      const work = join(dir, "git");
      await mkdir(work);
      const env = {
        HOME: dir,
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSH_VARIANT: "ssh",
        GIT_SSH_COMMAND:
          'ssh -F /dev/null -i "$HOME/key" -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile="$HOME/known_hosts"',
      };
      async function git(...args) {
        try {
          await promisify(execFile)("git", ["-c", "core.hooksPath=/dev/null", ...args], {
            env,
            cwd: work,
            timeout: 900000,
            maxBuffer: 1024 * 1024,
          });
        } catch {
          throw Error(
            "Échec du transfert Git LFS. Vérifiez Git LFS, OpenSSH et les droits de la clé. Volumes conservés.",
          );
        }
      }
      await git("init", "--quiet", "-b", plan.branch);
      await git("lfs", "version");
      const source = await call("files/" + event);
      const digest = createHash("sha256");
      let size = 0;
      const local = join(dir, "file");
      await pipeline(
        source.body,
        async function* (bytes) {
          for await (const data of bytes) {
            size += data.length;
            digest.update(data);
            yield data;
          }
        },
        createWriteStream(local, { flags: "wx", mode: 0o600 }),
      );
      if (size !== plan.size) throw Error("Fichier incomplet. Volumes conservés.");
      const oid = digest.digest("hex");
      const base = join(work, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
      await mkdir(base, { recursive: true });
      await rename(local, join(base, oid));
      const auth = await post("github/ssh", {});
      if (
        auth.repo !== plan.repo ||
        auth.branch !== plan.branch ||
        auth.remote !== "git@github.com:" + plan.repo + ".git" ||
        !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(plan.repo)
      )
        throw Error("Destination GitHub modifiée.");
      await writeFile(join(dir, "key"), auth.privateKey, { flag: "wx", mode: 0o600 });
      await writeFile(
        join(dir, "known_hosts"),
        "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n",
      );
      await git("remote", "add", "origin", auth.remote);
      await git("lfs", "push", "--object-id", "origin", oid);
      const result = await action("finish", { lease, oid });
      success = true;
      print(result);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
      if (!success) await action("release", { lease }).catch(() => {});
    }
    return;
  }
  // Aucun chemin fourni par l’agent ne doit sortir du dossier courant.
  async function localFile(path, output = false) {
    const project = await get("project");
    const root = await realpath(".");
    if (project.objective && project.folder && basename(root) !== project.folder)
      throw Error("Lancez le client à la racine du dossier " + project.folder + ".");
    const parts = path.split("/");
    if (
      parts.some(
        (part) =>
          !part || part === "." || part === ".." || part.trim() !== part || /[\\:\x00-\x1f]/.test(part),
      )
    )
      throw Error("Chemin local refusé.");
    let current = root;
    for (const [i, part] of parts.entries()) {
      current = join(current, part);
      const last = i === parts.length - 1;
      if (output && last) break; // writeFile avec wx refuse toute destination existante.
      const info = await lstat(current);
      if (info.isSymbolicLink() || (last ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()))
        throw Error("Fichier ou lien refusé.");
    }
    return current;
  }
  if (cmd === "projet") return print(await get("project"));
  if (cmd === "credits") {
    if (!value) return print(await get("flow-credits"));
    if (
      !["start", "generation"].includes(value) ||
      (target !== "indisponible" && !/^\d+(?:\.\d+)?$/.test(target)) ||
      rest.length > 1 ||
      (rest.length && (value !== "generation" || !/^\d+$/.test(rest[0])))
    )
      throw Error("Utilisez credits start|generation solde|indisponible [id].");
    const remaining = target === "indisponible" ? null : Number(target);
    if (remaining > Number.MAX_SAFE_INTEGER) throw Error("Solde invalide.");
    return print(
      await post("flow-credits", {
        reason: value,
        remaining,
        job: rest.length ? Number(rest[0]) : null,
      }),
    );
  }
  if (cmd === "contexte") return print(await get("context"));
  const states = new Map([
    ["reprendre", "running"],
    ["pause", "paused"],
    ["valider", "review"],
    ["terminer", "done"],
  ]);
  if (states.has(cmd)) return print(await post("state", { state: states.get(cmd) }));
  if (cmd === "notes") return print(await get("notes"));
  if (cmd === "note" && value) return print(await get("notes?name=" + encodeURIComponent(value)));
  if (cmd === "sauver" && value) {
    const file = await localFile(value);
    if ((await stat(file)).size > 256000) throw Error("Note trop longue.");
    const { name, edited } = await post("notes", {
      name: basename(value),
      text: await readFile(file, "utf8"),
    });
    return print({ name, edited });
  }
  if (cmd === "suite" && value) return print(await post("work", { next: [value, target, ...rest].filter(Boolean).join(" ") }));
  if (cmd === "travail") {
    if (!value) return print(await get("work"));
    if (!target) throw Error("Indiquez la tâche en cours et la suite prévue.");
    return print(await post("work", { task: value, next: target, waitFor: rest.map(Number) }));
  }
  if (cmd === "progression" && /^\d+$/.test(value) && target && rest.length)
    return print(
      await post("jobs/" + value + "/progress", {
        stage: rest.join(" "),
        percent: target === "-" ? null : Number(target),
      }),
    );
  if (cmd === "productions" && (!value || /^\d+$/.test(value)))
    return print(await get("jobs" + (value ? "/" + value : "")));
  if (cmd === "commander" && value && target && rest.length) {
    const data = { ref: value, kind: target };
    while (rest.length) {
      const flag = rest[0];
      if (flag === "--muse" || flag === "--twin") {
        if (data.assignee) throw Error("Choisissez un seul agent.");
        data.assignee = rest.shift() === "--muse" ? "B" : "C";
      } else if (flag === "--modele" || flag === "--model") {
        rest.shift();
        if (data.model || !rest[0]) throw Error("Indiquez un seul modèle.");
        data.model = rest.shift();
      } else if (flag === "--images") {
        rest.shift();
        if (data.images || !/^#?[1-9]\d*(?:,#?[1-9]\d*)*$/.test(rest[0] ?? ""))
          throw Error("Indiquez les numéros des images séparés par des virgules.");
        data.images = rest.shift().split(",").map((id) => Number(id.replace(/^#/, "")));
      } else break;
    }
    return print(await post("jobs", { ...data, brief: rest.join(" ") }));
  }
  const actions = new Map([
    ["prendre", "running"],
    ["livrer", "done"],
    ["echec", "failed"],
    ["annuler", "cancelled"],
  ]);
  if (actions.has(cmd) && /^\d+$/.test(value)) {
    const data = { state: actions.get(cmd) };
    if (cmd === "livrer") data.file = Number(target);
    else if (target) data.detail = [target, ...rest].join(" ");
    return print(await post("jobs/" + value, data));
  }
  if (cmd === "missions" || cmd === "veille") {
    let interval = 90000;
    do {
      const start = Date.now();
      try {
        const data = await get("watch");
        if (Number.isInteger(data.pollSeconds) && data.pollSeconds > 0 && data.pollSeconds <= 1800)
          interval = data.pollSeconds * 1000;
        if (data.stop) return print(data);
        if (cmd === "veille" && data.reminder) {
          const { incident, message } = data.reminder;
          try {
            const sent = await post("remind", { incident });
            data.notification = { ...sent, incident, message };
          } catch (error) {
            // L’autre agent a pu confirmer le rappel, ou Cerveau a repris entre-temps.
            if (error.status !== 409) throw error;
          }
          data.reminder = null;
        }
        print(data);
      } catch (error) {
        if (cmd !== "veille" || [401, 403].includes(error.status)) throw error;
        console.error("Veille interrompue, nouvel essai dans " + interval / 1000 + " s.", error.message);
      }
      if (cmd === "missions") return;
      await sleep(Math.max(1000, interval - (Date.now() - start)));
    } while (true);
  }
  if (cmd === "vu" && value) return print(await post("seen", { event: Number(value) }));
  if (cmd === "relancer" && value) return print(await post("remind", { incident: Number(value) }));
  if (cmd === "dossier")
    return print(await get("storage" + (value ? "?cursor=" + encodeURIComponent(value) : "")));
  if (cmd === "deposer" && value) {
    const file = await localFile(value);
    if ((await stat(file)).size > 90 * 1048576) throw Error("Maximum 90 Mio");
    const bytes = await readFile(file);
    return print(
      await (
        await call("storage?path=" + encodeURIComponent(target || value), bytes, {
          "Content-Type": "application/octet-stream",
          "X-Content-Sha1": createHash("sha1").update(bytes).digest("hex"),
        })
      ).json(),
    );
  }
  if (cmd === "statut") return print(await (await call("status")).json());
  if (cmd === "questions")
    return print(
      await (await call("questions" + (value ? "?before=" + encodeURIComponent(value) : ""))).json(),
    );
  if (["joindre", "variantes"].includes(cmd) && value) {
    const args = [target, ...rest];
    const compare = cmd === "variantes";
    if (args.length % 2 || args.length < (compare ? 4 : 2) || args.length > (compare ? 8 : 10))
      throw Error("Fournissez un identifiant et un titre par fichier.");
    const files = [];
    for (let i = 0; i < args.length; i += 2) {
      if (!/^[1-9]\d*$/.test(args[i])) throw Error("Identifiant de fichier invalide.");
      files.push({ fileId: Number(args[i]), label: args[i + 1] });
    }
    return print(await post("questions", { text: value, [compare ? "files" : "attachments"]: files }));
  }
  if (["demander", "choix", "comparer"].includes(cmd) && value) {
    const body = { text: value };
    if (cmd === "choix") body.choices = [target, ...rest];
    if (cmd === "comparer") body.images = [target, ...rest].map(Number);
    return print(
      await (
        await call("questions", JSON.stringify(body), { "Content-Type": "application/json" })
      ).json(),
    );
  }
  if (["reponse", "attendre"].includes(cmd) && /^\d+$/.test(value)) {
    do {
      const q = await (await call("questions/" + value)).json();
      if (cmd === "reponse" || q.answer) return print(q);
      await sleep(5000);
    } while (true);
  }
  if (cmd === "moi") return print(await (await call("me")).json());
  if (cmd === "repondre" || cmd === "reagir") {
    const event = Number(value?.replace(/^#/, ""));
    if (!Number.isSafeInteger(event) || event <= 0) throw Error("Numéro de message invalide.");
    if (cmd === "reagir") {
      if (!["like", "love", "laugh", "wow", "question", "retirer"].includes(target))
        throw Error("Réaction inconnue.");
      return print(await post("reactions", { event, reaction: target === "retirer" ? null : target }));
    }
    const attachments = rest.map(Number);
    if (!target?.trim() && !rest.length) throw Error("Texte ou document requis.");
    if (rest.length > 5 || attachments.some(id => !Number.isSafeInteger(id) || id <= 0))
      throw Error("Indiquez au plus cinq identifiants de fichiers.");
    return print(await post("messages", {
      replyTo: event, text: target, ...(rest.length ? { attachments } : {}),
    }));
  }
  if ((cmd === "dire" || cmd === "final") && value)
    return print(await post("messages", { text: value, ...(cmd === "final" && { final: true }) }));
  if (cmd === "envoyer" && value) {
    const file = await localFile(value);
    const size = (await stat(file)).size;
    if (size > 1048576) {
      const p = await get("project");
      const image = /\.(png|jpe?g|jfif|webp|gif|avif|bmp)$/i.test(value);
      if (size > (p.mediaMaxBytes || (image && p.imageMaxBytes) || 1048576))
        throw Error("Fichier trop grand pour le fil. Vérifiez le stockage lié.");
    }
    return print(
      await (
        await call(target ? "files?replyTo=" + encodeURIComponent(target) : "files", await readFile(file), {
          "X-File-Name": encodeURIComponent(basename(value)),
          "Content-Type": "application/octet-stream",
        })
      ).json(),
    );
  }
  if (((cmd === "recevoir" && /^\d+$/.test(value)) || (cmd === "retirer" && value)) && target) {
    const destination = await localFile(target, true);
    const response = await call(
      cmd === "recevoir" ? "files/" + value : "storage?path=" + encodeURIComponent(value),
    );
    // Une pièce jointe distante peut dépasser la mémoire disponible.
    const { open, unlink } = await import("node:fs/promises");
    const file = await open(destination, "wx", 0o600);
    try {
      await file.writeFile(response.body);
    } catch (error) {
      await file.close();
      await unlink(destination).catch(() => {});
      throw error;
    }
    await file.close();
    return print({ file: target });
  }
  if (cmd === "lire" || cmd === "suivre") {
    if (value !== undefined && !/^\d+$/.test(value)) throw Error("Curseur numérique attendu");
    let after = value;
    do {
      const data = await (await call("events" + (after === undefined ? "" : "?after=" + after))).json();
      if (cmd === "lire") return print(data);
      for (const item of data.items) {
        after = item.id;
        if (item.agent !== data.agent) print(item);
      }
      if (!data.more || !data.items.length) await sleep(5000);
    } while (true);
  }
  throw Error("Commande invalide. Consultez node ia.js --help");
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
