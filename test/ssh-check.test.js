import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, sshServer } from "edgeport/ssh";
import { generateSSH } from "../src/ssh.js";
import { testWrite } from "../src/ssh-check.js";

// Utiliser uniquement des flux en mémoire et des clés éphémères.
// Le client SSH signe réellement et le serveur vérifie la signature.
test("Test SSH · échange signé, Git local sans modification, refus et identité du serveur", async t => {
  const dir = mkdtempSync(join(tmpdir(), "echange-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args, input) => execFileSync("git", args, { cwd: dir, input });
  git(["init", "--bare", "-q"]);
  const agent = await generateSSH(), host = await generateSSH();
  const pub = pair => Buffer.from(pair.publicKey.split(" ")[1], "base64");
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "cloudflare:sockets")
        return { shortCircuit: true, url: "data:text/javascript,export const connect = (...args) => globalThis.sshTestSocket(...args)" };
      return next(specifier, context);
    },
  });
  t.after(() => { hooks.deregister(); delete globalThis.sshTestSocket; });
  let readOnly = false, calls = 0, update, command;
  const serve = sshServer({
    authTimeoutMs: 2000,
    hostKeys: () => [{ pem: host.privateKey }],
    authenticatePublicKey: (name, key) => name === "git" && pub(agent).equals(key.blob),
    exec: async session => {
      calls++;
      command = session.command;
      update = await new Response(session.stdin).text();
      if (readOnly) {
        await session.writeError("ERROR: Permission to test/demo.git denied to deploy key");
        return 1;
      }
      await session.write(git(["receive-pack", "."], update));
      return 0;
    },
  });
  globalThis.sshTestSocket = ({ hostname, port }) => {
    assert.equal(hostname, "ssh.github.com");
    assert.equal(port, 443);
    const controllers = [];
    const pipe = () => new TransformStream({ start(c) { controllers.push(c); } },
      { highWaterMark: 20 }, { highWaterMark: 20 });
    const a = pipe(), b = pipe();
    const closed = Promise.withResolvers();
    const side = (rx, tx) => ({
      readable: rx.readable, writable: tx.writable, opened: Promise.resolve({}),
      closed: closed.promise,
      async close() {
        for (const controller of controllers.splice(0)) controller.terminate();
        closed.resolve();
      },
    });
    serve(side(a, b), { remoteAddress: "local" }, {}, {});
    return side(b, a);
  };
  const open = options => connect({ ...options, hostKey: { verify: (_, key) => pub(host).equals(key) } });
  assert.equal((await testWrite("test/demo", agent.privateKey)).reason, "host");
  assert.equal((await testWrite("test/demo", host.privateKey, open)).reason, "auth");
  assert.equal(calls, 0);
  assert.deepEqual(await testWrite("test/demo", agent.privateKey, open), { ssh: true, write: true });
  assert.equal(command, "git-receive-pack 'test/demo.git'");
  assert.equal(update, "0000");
  assert.equal(git(["for-each-ref"]).length, 0);
  readOnly = true;
  assert.deepEqual(await testWrite("test/demo", agent.privateKey, open), { ssh: true, write: false, reason: "denied" });
  await assert.rejects(testWrite("test/de'mo", agent.privateKey, open), e => e.status === 400);
  assert.equal(calls, 2);
});

test("Test SSH · une panne ou une sortie inattendue ne confirme aucun droit", async () => {
  const offline = await testWrite("test/demo", "fake", async () => { throw Error("offline"); });
  assert.deepEqual(offline, { ssh: null, write: null, reason: "network" });
  const result = await testWrite("test/demo", "fake", async () => ({
    async close() {},
    async execStream() {
      return {
        stdout: new Response("Message inattendu").body,
        stderr: new Response("").body,
        exit: Promise.resolve({ code: 0 }),
        async write() {},
        async eof() {},
      };
    },
  }));
  assert.deepEqual(result, { ssh: true, write: null, reason: "protocol" });
});
