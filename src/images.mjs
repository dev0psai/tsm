// Kitty graphics (0.5.7). A pane can send images with the Kitty graphics
// protocol (APC "G" payloads, base64 PNG). tsm keeps the newest few per pane.
//
// The tsm window is a plain terminal and can't draw pixels, so:
//   config.images "open" (default): a marker in the pane; Enter on it (or
//     prefix i) opens the image in the system viewer (open / xdg-open).
//   "marker": the marker only.
//   "off": images are ignored.
// The raw payloads stay available (tsm.images) for a terminal that draws them
// itself, e.g. `tsm --machine` from a Kitty terminal.
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = join(tmpdir(), "tsm-images");
/** Write one image to a temp file and return its path. */
export function imageFile(im) {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `tsm-${im.id.replace(/[^a-z0-9]/gi, "") || "img"}.png`);
  writeFileSync(f, Buffer.from(im.data, "base64"));
  return f;
}
