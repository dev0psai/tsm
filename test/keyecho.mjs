// Test helper: a full-screen program (alternate screen, no mouse tracking) that
// prints every input byte it gets as hex, at once.
process.stdout.write("\x1b[?1049hKEYECHO\r\n");
process.stdin.setRawMode?.(true);
process.stdin.on("data", (d) => process.stdout.write(`IN ${[...d].map((b) => b.toString(16).padStart(2, "0")).join(" ")}\r\n`));
