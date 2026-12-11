// Settings writes that carry user INTENT the CLI needs to see — kept vscode-free
// so `node --test` can cover them.
//
// Two CLI 1.4.222 contracts the extension has to honour:
//
//  1. `autodev deprovision` adds "pixel-office" to `disabledBuiltinMcp` so the
//     next sync doesn't re-create the server. The CLI's explicit `connect`
//     clears that opt-out only when it binds a DIFFERENT wsUrl (a container
//     entrypoint reconnecting to the same URL must not undo a deprovision).
//     The extension's Connect command is always a deliberate user action, so
//     it also clears the opt-out on a same-URL reconnect
//     (clearOfficeMcpOptOut), the same as `autodev mcp enable pixel-office`.
//
//  2. The loop's one-time `resumeSession` migration (applyLoopResumeDefault)
//     flips a defaulted `false` to `true` unless the key is marked explicit in
//     the `_explicit` list. The sidebar writes the WHOLE settings object (a
//     defaults dump), so a user's toggle must be recorded with
//     markExplicitSetting, and the on-disk marker must survive every later save.

import {
  EXPLICIT_SETTINGS_MARKER,
  loadSettingsForRoot,
  markExplicitSetting,
  mergeSettingsForRoot,
} from 'autodev-cli/core/settingsLoader';

export const OFFICE_MCP_SERVER = 'pixel-office';

/**
 * Remove "pixel-office" from the workspace's `disabledBuiltinMcp` opt-out.
 * Returns true when it changed the file; the caller must then re-sync the
 * project MCP config so the server is written back.
 */
export function clearOfficeMcpOptOut(root: string): boolean {
  const cur = loadSettingsForRoot(root).disabledBuiltinMcp ?? [];
  if (!cur.includes(OFFICE_MCP_SERVER)) { return false; }
  mergeSettingsForRoot(root, { disabledBuiltinMcp: cur.filter((n) => n !== OFFICE_MCP_SERVER) });
  return true;
}

/**
 * Carry the on-disk `_explicit` marker into `next`, so a settings payload from
 * the webview (which may hold a stale copy of the marker, or none) can never
 * drop a key the CLI recorded as the user's choice.
 */
export function keepExplicitMarker<T extends object>(onDisk: T, next: T): T {
  const disk = onDisk as Record<string, unknown>;
  const out = { ...next } as Record<string, unknown>;
  if (Array.isArray(disk[EXPLICIT_SETTINGS_MARKER])) {
    out[EXPLICIT_SETTINGS_MARKER] = disk[EXPLICIT_SETTINGS_MARKER];
  } else {
    delete out[EXPLICIT_SETTINGS_MARKER];
  }
  return out as T;
}

/**
 * After a save, record `resumeSession` as the user's explicit choice when the
 * save changed it. Returns true when it marked the key.
 */
export function noteResumeSessionChoice(root: string, before: unknown, after: unknown): boolean {
  if (Boolean(before) === Boolean(after)) { return false; }
  markExplicitSetting(root, 'resumeSession');
  return true;
}
