// ---------------------------------------------------------------------------
// Webview → extension messages of the Pixel Office and SyntheticMem cards.
//
// vscode-free: sidebar.ts passes the VS Code calls in as ConnectionDeps, so
// node --test covers every branch. The webview sends only an action name, and
// for a retry the mode to repeat. URLs and keys never come from the webview:
// "Open office" opens the URL resolved from this folder's own connection.
// ---------------------------------------------------------------------------

import type { MemoryConnection, OfficeConnection } from './connectionState';
import { redactOAuthText } from './oauthClient';
import { clearSignIn, emitSignIn, type SignInMode, type SignInTarget } from './signInEvents';

export interface ConnectionDeps {
  workspaceRoot(): string | undefined;
  /** Run `autodev.connectOffice` with this mode. */
  runConnect(mode: SignInMode): PromiseLike<unknown>;
  /** Ask which way to switch office. Undefined when the user closed the picker. */
  pickOfficeMode(current: OfficeConnection): PromiseLike<SignInMode | undefined>;
  /** Abort the browser sign-in that is waiting. False when none is. */
  cancelSignIn(): boolean;
  /** This folder's resolved office connection, fresh. */
  office(): PromiseLike<OfficeConnection>;
  openExternal(url: string): PromiseLike<unknown>;
  /** Modal confirmation. True only when the user picked `action`. */
  confirm(message: string, detail: string, action: string): PromiseLike<boolean>;
  loopActive(): boolean;
  stopLoop(): PromiseLike<unknown>;
  /** Stop the loop, then Start it again so it reads the current binding. */
  restartLoop(): PromiseLike<unknown>;
  /** This folder's resolved SyntheticMem connection, fresh. */
  memory(): PromiseLike<MemoryConnection>;
  /** The user kept SyntheticMem: re-send the Tools tab state so the header checkbox shows on again. */
  memoryKept(): PromiseLike<unknown>;
  disconnectOffice(root: string): PromiseLike<{ settingsChanged: boolean; warning?: string }>;
  /** Why Disconnect cannot rewrite settings.json (JSONC, broken), checked before anything changes. */
  checkDisconnect(root: string): string | undefined;
  disconnectMemory(root: string): PromiseLike<{ revoked: boolean; warning?: string }>;
  /** Re-sync MCP config and tell the Tools tab the entry was removed. */
  afterMemoryRemoved(): PromiseLike<unknown>;
  /** Re-render both cards (always posts, so an optimistic spinner clears). */
  refresh(): PromiseLike<unknown>;
  /** Open the MCP doctor panel (`AutoDev: Check MCP setup`). */
  checkMcp(): PromiseLike<unknown>;
  notify(kind: 'info' | 'warn' | 'error', text: string): void;
}

/** Messages this module answers. sidebar.ts routes them here first. */
export const CONNECTION_COMMANDS: ReadonlySet<string> = new Set([
  'signInOffice',
  'signInOfficeCustom',
  'pasteOfficeInvite',
  'switchOffice',
  'retrySignIn',
  'cancelSignIn',
  'openOffice',
  'disconnectOffice',
  'signInMemory',
  'restartAgent',
  'disconnectMemory',
  'disableSyntheticmem',
  'connectionsReady',
  'checkMcpSetup',
]);

const MODES: readonly SignInMode[] = ['office', 'office-custom', 'paste', 'memory'];

function asMode(value: unknown): SignInMode | undefined {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value) ? value as SignInMode : undefined;
}

function asTarget(value: unknown): SignInTarget | undefined {
  return value === 'office' || value === 'memory' ? value : undefined;
}

function officeLabel(office: OfficeConnection): string {
  return office.officeName || office.officeSlug || office.host || 'the office';
}

function isWebUrl(url: string | undefined): url is string {
  if (!url) { return false; }
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

const MANAGED_NOTICE = 'AutoDev: The AutoDev app runs this folder\'s office connection. Change it in the app.';
const STOPS_TASK = 'This stops the agent running in this window, and the task it is working on.';

async function startConnect(mode: SignInMode, deps: ConnectionDeps): Promise<void> {
  try {
    await deps.runConnect(mode);
  } catch (err) {
    const message = err instanceof Error ? redactOAuthText(err.message) : 'Sign-in failed.';
    emitSignIn(mode, 'failed', message);
  }
}

/** Office sign-in, paste or switch in a folder the AutoDev app manages: refuse. */
async function managedRefusal(mode: SignInMode, deps: ConnectionDeps): Promise<boolean> {
  if (mode === 'memory') { return false; }
  const office = await deps.office();
  if (!office.managed || !office.connected) { return false; }
  deps.notify('info', MANAGED_NOTICE);
  return true;
}

async function officeConnect(mode: SignInMode, deps: ConnectionDeps): Promise<void> {
  if (await managedRefusal(mode, deps)) { return; }
  await startConnect(mode, deps);
}

/** Same agent, same server, same key: nothing to restart for. */
function sameBinding(a: OfficeConnection, b: OfficeConnection): boolean {
  return a.connected === b.connected && a.host === b.host && a.agentSlug === b.agentSlug && a.tokenHint === b.tokenHint;
}

async function switchOfficeFlow(deps: ConnectionDeps): Promise<void> {
  const before = await deps.office();
  if (before.managed && before.connected) {
    deps.notify('info', MANAGED_NOTICE);
    return;
  }
  const running = deps.loopActive();
  if (running) {
    // The loop reads its binding once, at Start. Switching under it would leave it in the old office.
    const ok = await deps.confirm(
      'Switch office and restart the agent?',
      `After you switch, AutoDev restarts the agent so it joins the new office. ${STOPS_TASK}`,
      'Switch and restart',
    );
    if (!ok) { return; }
  }
  const mode = await deps.pickOfficeMode(before);
  if (!mode) { return; }
  await startConnect(mode, deps);
  if (!running) { return; }
  const after = await deps.office();
  // The browser flow can take minutes: restart only a loop that is still running.
  if (after.connected && !sameBinding(before, after) && deps.loopActive()) { await deps.restartLoop(); }
}

async function restartFlow(deps: ConnectionDeps): Promise<void> {
  const office = await deps.office();
  if (!office.canRestart) { return; }
  const ok = await deps.confirm(
    'Restart the agent in the new office?',
    STOPS_TASK,
    'Restart agent',
  );
  if (ok) { await deps.restartLoop(); }
}

async function disconnectOfficeFlow(deps: ConnectionDeps): Promise<void> {
  const root = deps.workspaceRoot();
  if (!root) { return; }
  const office = await deps.office();
  if (!office.connected) { return; }
  if (!office.canDisconnect) {
    deps.notify('info', 'AutoDev: This folder is managed by the AutoDev app. Disconnect it there.');
    return;
  }
  // Refuse before the confirm and before stopping the agent, not after.
  const problem = deps.checkDisconnect(root);
  if (problem) {
    deps.notify('error', `AutoDev: Could not disconnect: ${redactOAuthText(problem)}`);
    return;
  }
  const name = officeLabel(office);
  const running = deps.loopActive();
  // Same freshness rule as the card (resolveOfficeConnection: onlineElsewhere).
  const detail = ['The agent goes offline and this folder forgets its office key. The agent stays in the office, so you can sign in again later.'];
  if (running) { detail.push(STOPS_TASK); }
  if (office.onlineElsewhere && !running) { detail.push('It is running in another AutoDev window, a terminal or the AutoDev app right now. Stop it there too.'); }
  const ok = await deps.confirm(`Disconnect this folder from ${name}?`, detail.join(' '), 'Disconnect');
  if (!ok) { return; }
  if (deps.loopActive()) { await deps.stopLoop(); }
  try {
    const result = await deps.disconnectOffice(root);
    clearSignIn('office');
    deps.notify('info', `AutoDev: Disconnected from ${name}.`);
    if (result.warning) { deps.notify('warn', `AutoDev: Disconnected, but the MCP config sync failed: ${result.warning}`); }
  } catch (err) {
    const message = err instanceof Error ? redactOAuthText(err.message) : String(err);
    deps.notify('error', `AutoDev: Could not disconnect: ${message}`);
  }
}

async function disconnectMemoryFlow(deps: ConnectionDeps): Promise<void> {
  const root = deps.workspaceRoot();
  if (!root) { return; }
  const memory = await deps.memory();
  const ok = await deps.confirm(
    'Disconnect SyntheticMem from this folder?',
    memory.source === 'sign-in'
      ? 'This revokes the key this folder signed in with. The agent\'s memories stay on SyntheticMem; sign in again to use them.'
      : 'This removes the key from this folder. The key itself stays valid on SyntheticMem.',
    'Disconnect',
  );
  if (!ok) {
    await deps.memoryKept();
    return;
  }
  const removed = await deps.disconnectMemory(root);
  clearSignIn('memory');
  await deps.afterMemoryRemoved();
  if (removed.warning) {
    deps.notify('warn', `AutoDev: SyntheticMem was removed here, but the server key was not revoked: ${removed.warning}`);
  } else {
    deps.notify('info', 'AutoDev: SyntheticMem memory server removed.');
  }
}

/**
 * Handle one card message. Returns false when `msg` is not a card message,
 * so the caller's own switch handles it. Every handled message ends with a
 * re-render.
 */
export async function handleConnectionMessage(msg: unknown, deps: ConnectionDeps): Promise<boolean> {
  if (!msg || typeof msg !== 'object') { return false; }
  const m = msg as { command?: unknown; mode?: unknown; target?: unknown };
  const command = typeof m.command === 'string' ? m.command : '';
  if (!CONNECTION_COMMANDS.has(command)) { return false; }
  try {
    switch (command) {
      case 'signInOffice': await officeConnect('office', deps); break;
      case 'signInOfficeCustom': await officeConnect('office-custom', deps); break;
      case 'pasteOfficeInvite': await officeConnect('paste', deps); break;
      case 'signInMemory': await startConnect('memory', deps); break;
      case 'retrySignIn': {
        const mode = asMode(m.mode);
        if (mode) { await officeConnect(mode, deps); }
        break;
      }
      case 'switchOffice': await switchOfficeFlow(deps); break;
      case 'restartAgent': await restartFlow(deps); break;
      case 'cancelSignIn': {
        if (!deps.cancelSignIn()) {
          // Nothing waiting (it already finished). Drop the stale spinner.
          const target = asTarget(m.target) ?? 'office';
          clearSignIn(target);
        }
        break;
      }
      case 'openOffice': {
        const office = await deps.office();
        if (office.connected && isWebUrl(office.officeUrl)) {
          await deps.openExternal(office.officeUrl);
        } else {
          deps.notify('warn', 'AutoDev: This folder has no office page to open.');
        }
        break;
      }
      case 'disconnectOffice': await disconnectOfficeFlow(deps); break;
      case 'disconnectMemory':
      case 'disableSyntheticmem': await disconnectMemoryFlow(deps); break;
      case 'connectionsReady': break;
      case 'checkMcpSetup':
        try { await deps.checkMcp(); }
        catch (err) {
          const message = err instanceof Error ? redactOAuthText(err.message) : 'The MCP check failed.';
          deps.notify('error', `AutoDev: ${message}`);
        }
        break;
    }
  } finally {
    await deps.refresh();
  }
  return true;
}

/** Quick-pick rows for "Switch office" (labels only; sidebar.ts shows them). */
export function switchOfficeChoices(current: OfficeConnection): Array<{ label: string; description: string; mode: SignInMode }> {
  const rows: Array<{ label: string; description: string; mode: SignInMode }> = [
    { label: '$(sign-in) Sign in to Pixel Office', description: 'app.pixeloffice.org — pick an office and agent in the browser', mode: 'office' },
    { label: '$(server) Sign in to a self-hosted office', description: 'Use a different office address', mode: 'office-custom' },
    { label: '$(link) Paste an invite link', description: 'Setup URL or WebSocket URL from the office', mode: 'paste' },
  ];
  if (current.selfHosted) {
    // Put the way they connected first.
    rows.unshift(rows.splice(1, 1)[0]);
  }
  return rows;
}
