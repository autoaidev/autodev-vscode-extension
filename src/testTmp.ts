// Shared temp directories for the extension tests.
//
// makeTmp(prefix) is mkdtempSync(path.join(os.tmpdir(), prefix)) plus removal:
//   - node:test after() — the current test, or the whole file when called
//     while that file is loading. after() still runs when the test fails.
//   - process exit, because process.exit() skips after() and finally.
//
// withTmp() is the explicit finally path: the directory is removed when fn
// returns or throws, without waiting for the test to end. removeTmp() drops
// one tracked path immediately. prefix is passed through unchanged (include
// the trailing dash yourself, same as mkdtempSync).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after } from 'node:test';

const tracked = new Set<string>();
let exitHooked = false;

function removeAll(): void {
  const list = [...tracked].reverse();
  tracked.clear();
  for (const dir of list) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

function hookExit(): void {
  if (exitHooked) { return; }
  exitHooked = true;
  process.on('exit', removeAll);
}

/** Remember `target` (a directory or a file path) and delete it when this test ends. */
export function trackTmp(target: string): string {
  hookExit();
  tracked.add(target);
  after(() => removeTmp(target));
  return target;
}

/** Drop one tracked path now. Used from finally blocks. */
export function removeTmp(target: string): void {
  tracked.delete(target);
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best-effort */ }
}

/** Create a temp directory under os.tmpdir() and register it for removal. */
export function makeTmp(prefix: string): string {
  hookExit();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tracked.add(dir);
  after(() => removeTmp(dir));
  return dir;
}

/**
 * Create a temp directory, run `fn(dir)`, and always remove it from a finally
 * block. The process-exit hook is the backstop if `fn` calls process.exit
 * (that path skips finally).
 */
export async function withTmp<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = makeTmp(prefix);
  try {
    return await fn(dir);
  } finally {
    removeTmp(dir);
  }
}
