import { test } from "node:test";
import assert from "node:assert/strict";
import { watchStream } from "../src/watch.js";

test("Le flux attend 90 s entre passages, y compris à vide et après livraison", async () => {
  const signal = new AbortController().signal;
  const frames = [{ jobs: [] }, { jobs: [{ state: "running" }] }, { jobs: [] }, { stop: true }];
  const delays = [];
  let calls = 0;
  const stream = await watchStream(
    async () => Response.json(frames[calls++]),
    signal,
    async (ms) => delays.push(ms),
  );
  assert.deepEqual(
    (await stream.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    frames,
  );
  assert.deepEqual(delays, [90000, 90000, 90000]);
  assert.equal(calls, 4);
});
test("Une rotation du flux demande une reconnexion, une révocation arrête les lectures", async () => {
  const signal = new AbortController().signal;
  const stream = await watchStream(
    async () => Response.json({ stop: false }),
    signal,
    async () => {},
  );
  const frames = (await stream.text()).trim().split("\n");
  assert.equal(JSON.parse(frames.at(-1)).reconnect, true);
  let calls = 0;
  const revoked = await watchStream(
    async () => (++calls === 1 ? Response.json({}) : new Response("", { status: 401 })),
    signal,
    async () => {},
  );
  assert.equal((await revoked.text()).trim().split("\n").at(-1), '{"error":401}');
  assert.equal(calls, 2);
});

test("Le flux suit chaque changement de cadence jusqu’à l’arrêt explicite", async () => {
  const frames = [180, 90, 1800, 90].map((pollSeconds) => ({ pollSeconds }));
  frames.push({ stop: true });
  const delays = [];
  const stream = await watchStream(
    async () => Response.json(frames.shift()),
    new AbortController().signal,
    async (ms) => delays.push(ms),
  );
  await stream.text();
  assert.deepEqual(delays, [180000, 90000, 1800000, 90000]);
  assert.equal(frames.length, 0);
});
