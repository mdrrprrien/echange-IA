import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const password = randomBytes(24).toString("base64url");
try {
  writeFileSync(".dev.vars", "ADMIN_USERNAME=admin\nADMIN_PASSWORD=" + password + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  console.log("Identifiants créés dans .dev.vars. Gardez ce fichier privé.");
} catch (e) {
  if (e.code !== "EEXIST") throw e;
  console.error(".dev.vars existe déjà. Aucun changement.");
  process.exitCode = 1;
}
