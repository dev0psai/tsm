// Plugins (0.5.7): plain scripts in ~/.config/tsm/plugins/. Each exports
// handlers for server events. There is no registry and no install step:
// a file there is loaded, a file gone is not. A plugin that throws is logged
// and skipped; it never takes the server down.
//
// Events: "server.started", "pane.created", "pane.closed", "pane.focused",
// "pane.state" ({ pane, from, to }), "client.attached", "client.detached".
// The context handed to every handler:
//   { version, panes(), focus(id), send(id, text), notify(title, body), log(msg) }.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function loadPlugins(dir, ctx, log) {
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort(); } catch { return []; }
  const loaded = [];
  for (const f of files) {
    try {
      const mod = await import(pathToFileURL(join(dir, f)).href + `?t=${Date.now()}`);
      const handlers = mod.default;
      if (!handlers || typeof handlers !== "object") { log("plugin", f, "has no default export"); continue; }
      loaded.push({ file: f, handlers });
      log("plugin loaded:", f, Object.keys(handlers).join(","));
    } catch (e) { log("plugin", f, "failed:", e.message); }
  }
  const fire = (event, data) => {
    for (const p of loaded) {
      const fn = p.handlers[event];
      if (typeof fn !== "function") continue;
      Promise.resolve().then(() => fn(ctx, data)).catch((e) => log("plugin", p.file, event, "threw:", e.message));
    }
  };
  return { fire, files: loaded.map((p) => p.file) };
}
