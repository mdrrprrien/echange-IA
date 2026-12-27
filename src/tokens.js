// La clé reste dans les secrets Cloudflare. Le rôle et le projet lient chaque copie à son agent.
const encoder = new TextEncoder();
const parameters = (iv, project, agent) => ({
  name: "AES-GCM",
  iv,
  additionalData: encoder.encode(JSON.stringify(["echange-ia", project, agent])),
});

function key(env) {
  const value = env.TOKEN_ENCRYPTION_KEY;
  if (!/^[0-9a-f]{64}$/i.test(value ?? ""))
    throw Response.json({ error: "Configurez le secret TOKEN_ENCRYPTION_KEY du Worker." }, { status: 503 });
  const bytes = Uint8Array.from(value.match(/../g), (pair) => parseInt(pair, 16));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(env, project, agent, token) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = await crypto.subtle.encrypt(parameters(iv, project, agent), await key(env), encoder.encode(token));
  const stored = new Uint8Array(iv.length + box.byteLength);
  stored.set(iv);
  stored.set(new Uint8Array(box), iv.length);
  return stored.buffer;
}

export async function unseal(env, project, agent, stored) {
  const secret = await key(env);
  const bytes = new Uint8Array(stored);
  try {
    const plain = await crypto.subtle.decrypt(
      parameters(bytes.subarray(0, 12), project, agent), secret, bytes.subarray(12),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw Response.json({ error: "Copie illisible. Vérifiez la clé de chiffrement du Worker." }, { status: 503 });
  }
}
