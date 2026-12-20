import { expect, test } from "bun:test";
import { Duplex, PassThrough } from "node:stream";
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

test("a history larger than the limit reaches the viewer with later output behind it, and only that output counts", async () => {
  const size = 1024 * 1024;
  for (const chunks of [2, 5]) {
    const screen = new Terminal({ allowProposedApi: true });
    const received: Buffer[] = [];
    let take: (() => void) | undefined;
    // A viewer that takes the first write, the snapshot, only when told.
    const viewer = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        received.push(chunk);
        if (received.length === 1) take = done;
        else done();
      },
    });
    try {
      const forward = attachOutput(screen, viewer, () => "h".repeat(5 * size));
      await new Promise<void>(resolve => screen.write("", resolve));
      for (let i = 0; i < chunks; i++) forward(Buffer.alloc(size, "o"));
      expect(viewer.destroyed).toBe(chunks === 5);
      if (viewer.destroyed) continue;
      expect(received.map(bytes => bytes.length)).toEqual([5 * size]);
      take!();
      await Bun.sleep(10);
      forward(Buffer.from("live"));
      await Bun.sleep(10);
      expect(received.map(bytes => bytes.length)).toEqual([5 * size, size, size, 4]);
      expect(received.map(bytes => String.fromCharCode(bytes[0]))).toEqual(["h", "o", "o", "l"]);
    } finally {
      viewer.destroy();
      screen.dispose();
    }
  }
});

test("a viewer that is ended before it took the snapshot gets no later output and raises no error", async () => {
  const screen = new Terminal({ allowProposedApi: true });
  const received: Buffer[] = [];
  const errors: Error[] = [];
  let take: (() => void) | undefined;
  const viewer = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      received.push(chunk);
      if (received.length === 1) take = done;
      else done();
    },
  });
  viewer.on("error", error => errors.push(error));
  try {
    const forward = attachOutput(screen, viewer, () => "snapshot");
    await new Promise<void>(resolve => screen.write("", resolve));
    forward(Buffer.from("waiting"));
    // The client exits, which ends its viewer while the snapshot is on its way.
    viewer.end();
    forward(Buffer.from("late"));
    take!();
    await Bun.sleep(10);
    forward(Buffer.from("later"));
    await Bun.sleep(10);
    expect(errors).toEqual([]);
    expect(received.map(String)).toEqual(["snapshot"]);
  } finally {
    viewer.destroy();
    screen.dispose();
  }
});
