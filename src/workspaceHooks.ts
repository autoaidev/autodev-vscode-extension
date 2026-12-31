// Hook upkeep when the extension activates in a workspace.
//
// Since autodev-cli 1.10.31, areClaudeHooksInstalled / areCopilotHooksInstalled
// only answer yes or no. They no longer repair hook commands that do not run
// node, drop obsolete hook events, or refresh stale .autodev/scripts/hook-*.mjs
// bodies. repairWorkspaceHooks does that work now, so it runs first here, the
// same way the CLI's start, status, connect and task loop call it.
import {
  areClaudeHooksInstalled,
  areCopilotHooksInstalled,
  installHooks,
  repairWorkspaceHooks,
} from 'autodev-cli/hooksManager';

export interface WorkspaceHooksDeps {
  repair: (root: string) => { warning?: string };
  claudeCurrent: (root: string) => boolean;
  copilotCurrent: (root: string) => boolean;
  install: (root: string) => unknown;
}

const cliDeps: WorkspaceHooksDeps = {
  repair: repairWorkspaceHooks,
  claudeCurrent: areClaudeHooksInstalled,
  copilotCurrent: areCopilotHooksInstalled,
  install: (root) => installHooks('project', root),
};

export interface WorkspaceHooksResult {
  /** installHooks ran because the Claude or the Copilot entries were missing or stale. */
  reinstalled: boolean;
  /** Set when repair found a bad command and no Node.js runtime was available. */
  warning?: string;
}

/**
 * Repair, then reinstall when either side is not the current per-workspace form.
 * Call only when hooks are enabled and the folder is not an attached folder.
 * Repair errors are logged and do not stop the install check.
 */
export function maintainWorkspaceHooks(
  root: string,
  log: (line: string) => void,
  deps: WorkspaceHooksDeps = cliDeps,
): WorkspaceHooksResult {
  let warning: string | undefined;
  try {
    warning = deps.repair(root).warning;
    if (warning) { log(`Hook repair: ${warning}`); }
  } catch (err) {
    log(`Hook repair failed: ${(err as Error).message}`);
  }
  // Check Claude and Copilot independently. areHooksInstalled is an OR (either
  // side is enough for the UI badge), but we reinstall when either side is
  // stale or has duplicate legacy entries lingering.
  if (!deps.claudeCurrent(root) || !deps.copilotCurrent(root)) {
    log('Migrating hook commands to per-workspace JSONL sink…');
    deps.install(root);
    return { reinstalled: true, warning };
  }
  return { reinstalled: false, warning };
}
