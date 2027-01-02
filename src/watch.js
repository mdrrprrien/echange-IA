// Un seul passage authentifié par période. Aucun minuteur dans le Durable Object.
// Le client peut reprendre après une déconnexion sans perdre les demandes non acquittées.
const activeSeconds = 90;
const recoveryWindow = 5 * 60 * 60 * 1000;

// Le début de l’incident est commun aux deux agents et survit aux reconnexions.
export function watchInterval(brain, now) {
  if (["starting", "active", "waiting"].includes(brain.status)) return activeSeconds;
  if (brain.disconnected) {
    const remaining = brain.disconnectedSince + recoveryWindow - now;
    if (remaining > 0) return Math.min(30 * 60, Math.ceil(remaining / 1000));
  }
  return 3 * 60;
}

function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function watchStream(read, signal, sleep = delay) {
  // Refuser tout accès invalide avant d'ouvrir la connexion.
  let response = await read();
  if (!response.ok) return response;
  const abort = new AbortController();
  const close = () => abort.abort();
  if (signal.aborted) close();
  else signal.addEventListener("abort", close, { once: true });
  const encoder = new TextEncoder();
  let passes = 0, seconds = activeSeconds;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (passes) {
          await sleep(seconds * 1000, abort.signal);
          if (abort.signal.aborted) return;
          response = await read();
        }
        if (abort.signal.aborted) return;
        const frame = response.ok ? await response.json() : { error: response.status };
        if (Number.isInteger(frame.pollSeconds) && frame.pollSeconds > 0) seconds = frame.pollSeconds;
        // Une rotation de connexion laisse de la marge au budget de sous-requêtes.
        if (++passes >= 40 && !frame.stop && !frame.error) frame.reconnect = true;
        controller.enqueue(encoder.encode(JSON.stringify(frame) + "\n"));
        if (frame.stop || frame.reconnect || frame.error) close();
      } catch {
        close();
      } finally {
        if (abort.signal.aborted) {
          signal.removeEventListener("abort", close);
          try {
            controller.close();
          } catch {
            /* client déjà parti */
          }
        }
      }
    },
    cancel() {
      signal.removeEventListener("abort", close);
      close();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "Content-Encoding": "identity",
    },
  });
}
