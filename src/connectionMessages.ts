// ---------------------------------------------------------------------------
// Webview → extension messages of the Pixel Office and SyntheticMem cards.
//
// vscode-free: sidebar.ts passes the VS Code calls in as ConnectionDeps, so
// node --test covers every branch. The webview sends only an action name, and
// for a retry the mode to repeat. URLs and keys never come from the webview:
// "Open office" opens the URL resolved from this folder's own connection.
// ---------------------------------------------------------------------------

import type { OfficeConnection } from './connectionState';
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
  disconnectOffice(root: string): PromiseLike<{ settingsChanged: boolean; warning?: string }>;
  disconnectMemory(root: string): PromiseLike<{ revoked: boolean; warning?: string }>;
  /** Re-sync MCP config and tell the Tools tab the entry was removed. */
  afterMemoryRemoved(): PromiseLike<unknown>;
  /** Re-render both cards (always posts, so an optimistic spinner clears). */
  refresh(): PromiseLike<unknown>;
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
  'disconnectMemory',
  'disableSyntheticmem',
  'connectionsReady',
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

async function startConnect(mode: SignInMode, deps: ConnectionDeps): Promise<void> {
  try {
    await deps.runConnect(mode);
  } catch (err) {
    const message = err instanceof Error ? redactOAuthText(err.message) : 'Sign-in failed.';
    emitSignIn(mode, 'failed', message);
  }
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
  const name = officeLabel(office);
  // Online without a loop in this window: another process holds the connection.
  const elsewhere = office.status === 'online' && !deps.loopActive();
  const ok = await deps.confirm(
    `Disconnect this folder from ${name}?`,
    'The agent goes offline and this folder forgets its office key. The agent stays in the office, so you can sign in again later.'
      + (elsewhere ? ' It is running in another AutoDev window, a terminal or the AutoDev app right now. Stop it there too.' : ''),
    'Disconnect',
  );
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
      case 'signInOffice': await startConnect('office', deps); break;
      case 'signInOfficeCustom': await startConnect('office-custom', deps); break;
      case 'pasteOfficeInvite': await startConnect('paste', deps); break;
      case 'signInMemory': await startConnect('memory', deps); break;
      case 'retrySignIn': {
        const mode = asMode(m.mode);
        if (mode) { await startConnect(mode, deps); }
        break;
      }
      case 'switchOffice': {
        const office = await deps.office();
        const mode = await deps.pickOfficeMode(office);
        if (mode) { await startConnect(mode, deps); }
        break;
      }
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
