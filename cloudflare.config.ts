import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.js" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  worker: {
    name: "echange-ia",
    compatibilityDate: "2026-12-26",
    entrypoint,
    workersDev: true,
    exports: { Salon: exports.durableObject({ storage: "sqlite" }) },
    // Le premier déploiement web précède la saisie des secrets dans Cloudflare.
    // En production, le Worker refuse tout accès aux données sans les deux secrets.
    env:
      mode === "development"
        ? {
            ADMIN_USERNAME: bindings.secret(),
            ADMIN_PASSWORD: bindings.secret(),
            TOKEN_ENCRYPTION_KEY: bindings.secret(),
          }
        : {},
    observability: {
      enabled: true,
      headSamplingRate: 0.05,
      redactQueryString: true,
      traces: { enabled: true, headSamplingRate: 0.01 },
    },
  },
}));
