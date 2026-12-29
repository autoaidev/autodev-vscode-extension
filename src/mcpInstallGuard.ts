// Guards for the MCP install-status probe.
//
// autodev-cli's checker runs `npm ls` with a shell. A package name taken from
// a workspace `.mcp.json` is interpolated into that command line, so a name
// like `-rf` or `pkg>out` is not just a bad install — it is a shell argument.
// Callers must pass only the targets this module builds. Those targets use an
// allow-listed runner and, when they carry a package, a name that passes the
// npm package-name rules. The workspace's command string and args array are
// never returned.

export interface McpProbeTarget {
  command: string;
  args: string[];
}

export interface McpCommandEntry {
  command?: string;
  args?: string[];
}

/** npm's documented limit, including the `@scope/` prefix. */
const MAX_NPM_NAME_LENGTH = 214;

const NPM_BLACKLIST = new Set(['node_modules', 'favicon.ico']);

// First character is a letter or digit, so the name cannot start with `-`, `.`,
// or `_`. The rest are the URL-safe characters npm allows in a package name.
const NPM_SEGMENT = /^[a-z0-9][a-z0-9._~-]*$/;

const ALLOWED_RUNNERS = new Set(['npx', 'npm', 'node', 'uvx', 'uv']);

/**
 * True when `name` is a bare npm package name, including `@scope/name`.
 * Rejects a leading dash, uppercase, path separators, and shell metacharacters.
 * A version suffix (`pkg@1.2.3`) is not a package name — strip it first.
 */
export function isSafeNpmPackageName(name: string): boolean {
  if (typeof name !== 'string') { return false; }
  if (name.length === 0 || name.length > MAX_NPM_NAME_LENGTH) { return false; }
  if (name !== name.trim() || NPM_BLACKLIST.has(name)) { return false; }
  if (name.startsWith('@')) {
    const slash = name.indexOf('/');
    if (slash <= 1 || name.indexOf('/', slash + 1) !== -1) { return false; }
    return NPM_SEGMENT.test(name.slice(1, slash)) && NPM_SEGMENT.test(name.slice(slash + 1));
  }
  return NPM_SEGMENT.test(name);
}

/** `@scope/name@1.2.3` → `@scope/name`. Matches the install checker's bare-name split. */
export function bareNpmPackage(spec: string): string {
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    if (slash < 0) { return spec; }
    const tail = spec.slice(slash + 1);
    const at = tail.indexOf('@');
    return at < 0 ? spec : spec.slice(0, slash + 1) + tail.slice(0, at);
  }
  const at = spec.indexOf('@');
  return at < 0 ? spec : spec.slice(0, at);
}

function firstPositional(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('-')) {
      if (arg === '--from' || arg === '--with' || arg === '--python') { i++; }
      continue;
    }
    return arg;
  }
  return undefined;
}

function stringArgs(args: unknown): string[] {
  if (!Array.isArray(args)) { return []; }
  return args.filter((arg): arg is string => typeof arg === 'string');
}

/**
 * Map a project entry onto an allow-listed runner.
 * The Windows `cmd /c npx …` launcher this extension writes is unwrapped to
 * `npx`. Any other shell or interpreter is rejected.
 */
function normalizeRunner(entry: McpCommandEntry): { command: string; args: string[] } | null {
  if (typeof entry.command !== 'string') { return null; }
  const args = stringArgs(entry.args);
  if (entry.command === 'cmd' && args[0] === '/c' && args[1] === 'npx') {
    return { command: 'npx', args: args.slice(2) };
  }
  if (!ALLOWED_RUNNERS.has(entry.command)) { return null; }
  return { command: entry.command, args };
}

function packageSpec(command: string, args: readonly string[]): string | undefined {
  const positional = firstPositional(args);
  if (positional === undefined) { return undefined; }
  if (command === 'uv' || command === 'uvx') {
    return positional.split(/[=@<>!~]/, 1)[0];
  }
  return bareNpmPackage(positional);
}

/**
 * A probe target for one workspace `.mcp.json` entry, or null when the entry
 * must not be probed. `npx` is the runner whose package name reaches a shell,
 * so an npx entry with a package name that fails validation is dropped entirely.
 * Other allow-listed runners are probed by name only; a validated package is
 * attached for the badge and nothing else from the project args is copied.
 */
export function safeProjectProbeTarget(entry: McpCommandEntry): McpProbeTarget | null {
  const normalized = normalizeRunner(entry);
  if (!normalized) { return null; }
  const { command, args } = normalized;
  const spec = packageSpec(command, args);
  if (command === 'npx') {
    if (spec !== undefined) {
      if (!isSafeNpmPackageName(spec)) { return null; }
      return { command: 'npx', args: args.includes('-y') ? ['-y', spec] : [spec] };
    }
    // Flags with no package (`-rf`, `--ignore-scripts`) are not a runner check.
    // `-y` alone is the checker's own short-circuit, so it is safe to keep.
    const onlyY = args.every((arg) => arg === '-y');
    if (!onlyY && args.length > 0) { return null; }
    return { command: 'npx', args: args.includes('-y') ? ['-y'] : [] };
  }
  if (spec && isSafeNpmPackageName(spec)) { return { command, args: [spec] }; }
  return { command, args: [] };
}

/** Probe targets for every workspace entry that is safe to check. */
export function projectProbeTargets(entries: Record<string, McpCommandEntry | undefined>): McpProbeTarget[] {
  const targets: McpProbeTarget[] = [];
  for (const entry of Object.values(entries)) {
    if (!entry) { continue; }
    const target = safeProjectProbeTarget(entry);
    if (target) { targets.push(target); }
  }
  return targets;
}
