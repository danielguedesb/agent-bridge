import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { attachOutput } from "../team/terminal";

test("a redraw arriving while the attachment snapshot is pending reaches the viewer exactly once", async () => {
  const screen = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
  const snapshot = new SerializeAddon();
  screen.loadAddon(snapshot);
  const viewer = new PassThrough();
  const output: Buffer[] = [];
  viewer.on("data", bytes => output.push(bytes));
  try {
    screen.write("original");
    const forward = attachOutput(screen, viewer, () => snapshot.serialize({ scrollback: 0 }));
    const emit = (chunk: Buffer) => {
      screen.write(chunk);
      forward(chunk);
    };
    // A resize can trigger several PTY chunks before xterm parses the snapshot.
    const redraw = Buffer.from("\x1b[2J\x1b[Hresized →");
    emit(redraw.subarray(0, -1));
    emit(redraw.subarray(-1));
    expect(output).toHaveLength(0);
    await new Promise<void>(resolve => screen.write("", resolve));
    emit(Buffer.from(" live"));
    expect(Buffer.concat(output).toString()).toBe("original\x1b[2J\x1b[Hresized → live");
  } finally {
    viewer.destroy();
    screen.dispose();
  }
});

test("attachment backlog honors the same 4 MiB limit as a live viewer", async () => {
  const screen = new Terminal({ allowProposedApi: true });
  const viewer = new PassThrough();
  try {
    const forward = attachOutput(screen, viewer, () => "snapshot");
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 5; i++) forward(chunk);
    expect(viewer.destroyed).toBe(true);
    await new Promise<void>(resolve => screen.write("", resolve));
    expect(viewer.readableLength).toBe(0);
  } finally {
    viewer.destroy();
    screen.dispose();
  }
});
