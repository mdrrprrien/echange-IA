// Web Crypto génère la paire Ed25519. Seul l'encodage du conteneur
// suit le format openssh-key-v1 décrit dans PROTOCOL.key d'OpenSSH.
const uint32 = n => String.fromCharCode(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const field = bytes => uint32(bytes.length) + bytes;
const decode = value => atob(value.replace(/-/g, "+").replace(/_/g, "/"));

export async function generateSSH() {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const x = decode(jwk.x), seed = decode(jwk.d);
  if (x.length !== 32 || seed.length !== 32) throw Error("Export Ed25519 invalide");
  const publicBlob = field("ssh-ed25519") + field(x);
  const check = String.fromCharCode(...crypto.getRandomValues(new Uint8Array(4)));
  const comment = "echange-ia";
  let payload = check + check + publicBlob + field(seed + x) + field(comment);
  for (let i = 1; payload.length % 8; i++) payload += String.fromCharCode(i);
  const blob = "openssh-key-v1\0" + field("none") + field("none") + field("") +
    uint32(1) + field(publicBlob) + field(payload);
  return {
    publicKey: "ssh-ed25519 " + btoa(publicBlob) + " " + comment,
    privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\n" +
      btoa(blob).match(/.{1,70}/g).join("\n") + "\n-----END OPENSSH PRIVATE KEY-----\n",
  };
}
