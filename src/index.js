import { watchStream } from "./watch.js";
import page from "./ui/index.html?raw";
import style from "./ui/style.css?raw";
import mentions from "./ui/mentions.js?raw";
import formats from "./ui/formats.js?raw";
import activity from "./ui/activity.js?raw";
import app from "./ui/app.js?raw";
import compose from "./ui/compose.js?raw";
import promptModule from "./ui/prompt.js?raw";
import client from "../ia.js?raw";
import display from "@fontsource-variable/space-grotesk/files/space-grotesk-latin-wght-normal.woff2?inline";
import body from "@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2?inline";
import dmLicense from "@fontsource-variable/dm-sans/LICENSE?raw";
import spaceLicense from "@fontsource-variable/space-grotesk/LICENSE?raw";
export { Salon } from "./salon.js";

const assets = new Map([
  ["/", [page, "text/html"]],
  ["/mentions.js", [mentions, "text/javascript"]],
  ["/formats.js", [formats, "text/javascript"]],
  ["/activity.js", [activity, "text/javascript"]],
  ["/app.js", [app, "text/javascript"]],
  ["/compose.js", [compose, "text/javascript"]],
  ["/prompt.js", [promptModule, "text/javascript"]],
  ["/ia.js", [client, "text/plain"]],
  ["/style.css", [style.replace("DM_FONT", body).replace("GROTESK_FONT", display), "text/css"]],
  ["/fonts.txt", [dmLicense + "\n" + spaceLicense, "text/plain"]],
]);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const streaming = url.pathname === "/api/watch/stream" && request.method === "GET";
    const asset = assets.get(url.pathname);
    let response;
    try {
      if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
        response = new Response("HTTPS requis", { status: 403 });
      } else if (asset && request.method === "GET") {
        response = new Response(asset[0], { headers: { "Content-Type": asset[1] + "; charset=utf-8" } });
        if (url.pathname === "/ia.js")
          response.headers.set("Content-Disposition", 'attachment; filename="ia.js"');
      } else if (!/^\/(admin|api)\//.test(url.pathname)) {
        response = new Response("Introuvable", { status: 404 });
      } else if (!env.ADMIN_USERNAME?.trim() || !env.ADMIN_PASSWORD?.trim()) {
        response = Response.json(
          { error: "Configurez les secrets ADMIN_USERNAME et ADMIN_PASSWORD du Worker." },
          { status: 503 },
        );
      } else if (streaming) {
        url.pathname = "/api/watch";
        const read = () =>
          ctx.exports.Salon.getByName("principal").fetch(url.toString(), { headers: request.headers });
        const stream = await watchStream(read, request.signal);
        response = new Response(stream.body, stream);
      } else {
        const upstream = await ctx.exports.Salon.getByName("principal").fetch(request);
        response = new Response(upstream.body, upstream);
      }
    } catch {
      console.error(JSON.stringify({ event: "salon_indisponible" }));
      response = Response.json({ error: "Service temporairement indisponible" }, { status: 503 });
    }
    const h = response.headers;
    h.set("Cache-Control", streaming ? "no-store, no-transform" : "no-store");
    h.set(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; font-src 'self' data:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
    );
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "no-referrer");
    h.set("Cross-Origin-Resource-Policy", "same-origin");
    h.set("X-Frame-Options", "DENY");
    return response;
  },
};
