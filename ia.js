#!/usr/bin/env node
import { basename } from "node:path";
import { readFile, stat, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

async function main() {
  const [cmd, value, target, ...rest] = process.argv.slice(2);
  const { ECHANGE_URL, ECHANGE_TOKEN } = process.env;
  if (!cmd || cmd === "--help") {
    console.log(
      'node ia.js moi | lire [après_id] | suivre [après_id] | dire "texte" | envoyer fichier | recevoir id destination | statut | demander "question" | choix "question" option1 option2 … | comparer "question" id1 id2 … | questions | reponse id | attendre id',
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
      headers: { ...headers, Authorization: "Bearer " + ECHANGE_TOKEN },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      const details = await res.json().catch(() => ({}));
      throw Error(res.status + " " + (details.error || res.statusText));
    }
    return res;
  }
  const print = (data) => console.log(JSON.stringify(data));
  if (cmd === "statut") return print(await (await call("status")).json());
  if (cmd === "questions")
    return print(
      await (await call("questions" + (value ? "?before=" + encodeURIComponent(value) : ""))).json(),
    );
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
  if (cmd === "dire" && value) {
    return print(
      await (
        await call("messages", JSON.stringify({ text: value }), { "Content-Type": "application/json" })
      ).json(),
    );
  }
  if (cmd === "envoyer" && value) {
    if ((await stat(value)).size > 1048576) throw Error("Maximum 1 Mio");
    return print(
      await (
        await call("files", await readFile(value), {
          "X-File-Name": encodeURIComponent(basename(value)),
          "Content-Type": "application/octet-stream",
        })
      ).json(),
    );
  }
  if (cmd === "recevoir" && /^\d+$/.test(value) && target) {
    const response = await call("files/" + value);
    await writeFile(target, new Uint8Array(await response.arrayBuffer()), { flag: "wx", mode: 0o600 });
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
