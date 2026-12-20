import type { IBuffer, IBufferLine } from "@xterm/headless";

export type Point = { line: number; column: number };

function after(a: Point, b: Point) {
  return a.line > b.line || (a.line === b.line && a.column > b.column);
}

export function covers(a: Point, b: Point, line: number, column: number): boolean {
  if (after(a, b)) [a, b] = [b, a];
  return (line > a.line || (line === a.line && column >= a.column))
    && (line < b.line || (line === b.line && column <= b.column));
}

function clamp(row: IBufferLine, column: number) {
  return Math.max(0, Math.min(column, row.length - 1));
}

// Once scrollback fills, xterm's circular buffer can return a live row outside its bounds.
function lineAt(buffer: IBuffer, line: number) {
  return line >= 0 && line < buffer.length ? buffer.getLine(line) : undefined;
}

// Only the first cell of a wide glyph holds its text.
function lead(row: IBufferLine, column: number) {
  return column > 0 && row.getCell(column)?.getWidth() === 0 ? column - 1 : column;
}

export function textBetween(buffer: IBuffer, a: Point, b: Point): string {
  if (after(a, b)) [a, b] = [b, a];
  const last = Math.min(b.line, buffer.length - 1);
  let text = "";
  for (let line = Math.max(0, a.line); line <= last; line++) {
    const row = buffer.getLine(line);
    if (!row) continue;
    const start = line === a.line ? lead(row, clamp(row, a.column)) : 0;
    let end = line === b.line ? clamp(row, b.column) + 1 : row.length;
    // xterm trims unwritten cells at the row end, but a selection can end inside a gap.
    if (end < row.length) {
      while (end > start && row.getCell(end - 1)?.getChars() === "") end--;
    }
    text += row.translateToString(true, start, end);
    if (line < last && !buffer.getLine(line + 1)?.isWrapped) text += "\n";
  }
  return text;
}

function wordEdge(buffer: IBuffer, { line, column }: Point, step: -1 | 1): Point {
  let row = lineAt(buffer, line);
  if (!row) return { line, column };
  column = clamp(row, column);
  const edge = { line, column };
  while (row) {
    for (; column >= 0 && column < row.length; column += step) {
      const chars = row.getCell(lead(row, column))?.getChars();
      // xterm leaves a spare cell when a wide glyph cannot fit at the margin.
      if (!chars && column === row.length - 1) {
        const next = lineAt(buffer, line + 1);
        if (next?.isWrapped && next.getCell(0)?.getWidth() === 2) continue;
      }
      if (!chars?.trim()) return edge;
      edge.line = line;
      edge.column = column;
    }
    const next = lineAt(buffer, line + step);
    if (!next || !(step > 0 ? next : row).isWrapped) break;
    line += step;
    row = next;
    column = step > 0 ? 0 : row.length - 1;
  }
  return edge;
}

export function wordAt(buffer: IBuffer, point: Point): [Point, Point] {
  return [wordEdge(buffer, point, -1), wordEdge(buffer, point, 1)];
}

export function rowAt(buffer: IBuffer, point: Point): [Point, Point] {
  let first = point.line, last = first;
  if (!lineAt(buffer, first)) return [point, point];
  while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
  while (lineAt(buffer, last + 1)?.isWrapped) last++;
  return [{ line: first, column: 0 }, { line: last, column: buffer.getLine(last)!.length - 1 }];
}

type Env = Record<string, string | undefined>;
type Spawn = (command: string[], options: { stdin: Buffer; stdout: "ignore"; stderr: "ignore"; env: Env }) => void;

function clipboard(platform: NodeJS.Platform, which: typeof Bun.which, env: Env) {
  if (platform === "darwin") return ["pbcopy"];
  const wayland = env.WAYLAND_DISPLAY && which("wl-copy");
  if (wayland) return [wayland];
  if (!env.DISPLAY) return;
  const xclip = which("xclip");
  if (xclip) return [xclip, "-selection", "clipboard"];
  const xsel = which("xsel");
  if (xsel) return [xsel, "--clipboard", "--input"];
}

export function copy(text: string, write: (bytes: string) => void, platform = process.platform,
                     which = Bun.which, spawn: Spawn = Bun.spawn, env: Env = process.env): void {
  if (!text) return;
  const stdin = Buffer.from(text);
  try {
    const command = clipboard(platform, which, env);
    if (command) {
      if (platform === "darwin") {
        // LC_ALL overrides the UTF-8 locale pbcopy needs.
        env = { ...env, LC_CTYPE: "UTF-8" };
        delete env.LC_ALL;
      }
      spawn(command, { stdin, stdout: "ignore", stderr: "ignore", env });
      return;
    }
  } catch { /* A missing or unlaunchable tool can still fall back to OSC 52. */ }
  try {
    write("\x1b]52;c;" + stdin.toString("base64") + "\x07");
  } catch { /* The host terminal may already be gone. */ }
}
