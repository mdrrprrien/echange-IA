// Un seul passage authentifié par période. Aucun minuteur dans le Durable Object.
// Le client peut reprendre après une déconnexion sans perdre les demandes non acquittées.
export const pollSeconds = 90;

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
  let passes = 0;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (passes) {
          await sleep(pollSeconds * 1000, abort.signal);
          if (abort.signal.aborted) return;
          response = await read();
        }
        if (abort.signal.aborted) return;
        const frame = response.ok ? await response.json() : { error: response.status };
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
