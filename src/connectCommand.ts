import * as vscode from 'vscode';
import { applySetupUrl, applyWsUrl } from 'autodev-cli/connect';
import { ConfigManager } from 'autodev-cli/configManager';
import { loadSettings } from './settings';
import { clearOfficeMcpOptOut } from './settingsIntent';
import { clearCurrentOfficeSecret, protectCredentialCopies, registerOAuthUriHandler, startOAuthSignIn } from './oauthConnect';
import { issuerOrigin, OFFICE_WEB_HINT_STATE_KEY, PIXEL_OFFICE_ISSUER as pixelOfficeIssuer, redactOAuthText, SYNTHETICMEM_ISSUER as syntheticMemIssuer, type OAuthScope } from './oauthClient';
import { emitSignIn } from './signInEvents';
import { collectOfficeSources, resolveOfficeConnection, webHintFromSetupUrl } from './connectionState';

// ---------------------------------------------------------------------------
// "Connect" command
//
// One-click sign-in (OAuth authorization code + PKCE, client autodev-vscode)
// is the primary path: Pixel Office scope `office`, SyntheticMem scope
// `memory`. Pasting a setup URL or WebSocket URL still works and is the same
// bundled-CLI connect code as before:
//
// the user pastes EITHER a signed pixel-office setup URL
// (GET /api/offices/{slug}/agents/{id}/credentials → data.setupUrl) OR a plain
// office WebSocket URL (wss://host?token=…&endpoint=…). Both are consumed by
// the exact same code the bundled `autodev connect` command runs:
//
//   • setup URL  → applySetupUrl()  — fetch the signed credentials, then write
//                                     .autodev/settings.json + sync MCP config.
//   • WS URL     → applyWsUrl()     — parse token/endpoint, write settings +
//                                     sync MCP config (settings loader derives
//                                     serverBaseUrl/serverApiKey/webhookSlug).
//
// We invoke these in-process rather than spawning a shell: it is the identical
// bundled-CLI connect code (the extension already consumes autodev-cli as a
// library everywhere), it gives clean success/failure via try/catch instead of
// parsing terminal output, and it avoids the terminal-spawn race that
// VsProcessLauncher warns about.
//
// The setup URL is signed and single-use — treat it as a secret. Never echo it
// to logs or error toasts; sanitize any error text that might embed it.
// ---------------------------------------------------------------------------

type Logger = (msg: string) => void;

interface ConnectDeps {
  /** Extension output-channel logger (must never receive the raw URL). */
  log: Logger;
  /** Called after a successful bind so the sidebar re-reads settings/status. */
  onConnected: () => void;
}

type ConnectMode = 'office' | 'memory' | 'paste' | 'office-custom';

function parseConnectMode(arg: unknown): ConnectMode | undefined {
  const value = typeof arg === 'string' ? arg
    : arg && typeof arg === 'object' && 'mode' in arg ? (arg as { mode?: unknown }).mode
    : undefined;
  if (value === 'office' || value === 'memory' || value === 'paste' || value === 'office-custom') {
    return value;
  }
  return undefined;
}

/** Register `autodev.connectOffice` and the OAuth redirect handler. */
export function registerConnectCommand(
  context: vscode.ExtensionContext,
  deps: ConnectDeps,
): void {
  context.subscriptions.push(
    registerOAuthUriHandler(context, deps),
    vscode.commands.registerCommand('autodev.connectOffice', (arg?: unknown) => connectOffice(context, deps, arg)),
  );
}

/**
 * Strip anything that looks like a signed/secret URL out of a user-facing
 * string. Removes the exact URL the user pasted and redacts the query string of
 * any other URL (token/sig/endpoint live there).
 */
function redactUrls(text: string, secret: string): string {
  let out = text;
  if (secret) { out = out.split(secret).join('<url>'); }
  out = out.replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, '$1?<redacted>');
  out = out.replace(/(wss?:\/\/[^\s?]+)\?[^\s]*/gi, '$1?<redacted>');
  return out;
}

async function connectOffice(
  context: vscode.ExtensionContext,
  deps: ConnectDeps,
  arg?: unknown,
): Promise<void> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    vscode.window.showWarningMessage('AutoDev: Open a workspace folder before connecting to an office.');
    return;
  }

  let mode = parseConnectMode(arg);
  if (!mode) {
    const web = vscode.env.uiKind === vscode.UIKind.Web;
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: '$(sign-in) Sign in to Pixel Office',
          description: web ? 'Not supported in the browser editor — paste a URL' : 'One click in the browser',
          mode: 'office' as const,
        },
        {
          label: '$(sign-in) Sign in to SyntheticMem',
          description: web ? 'Not supported in the browser editor — paste a URL' : 'Hosted memory for this agent',
          mode: 'memory' as const,
        },
        {
          label: '$(link) Paste a setup URL or WebSocket URL',
          description: 'Invite link you already have',
          mode: 'paste' as const,
        },
        {
          label: '$(server) Sign in to a self-hosted Pixel Office',
          description: 'Use a different office address',
          mode: 'office-custom' as const,
        },
      ],
      { title: 'AutoDev: Connect', ignoreFocusOut: true, placeHolder: 'Sign in, or paste an invite link' },
    );
    if (!picked) { return; }
    mode = picked.mode;
  }

  // The AutoDev app runs the office connection of an attached folder or an
  // office character folder: it would rebind them on its next start anyway.
  if (mode !== 'memory') {
    let managed = false;
    try {
      const office = resolveOfficeConnection(await collectOfficeSources(context, root, { loopState: 'idle' }));
      managed = office.managed && office.connected;
    } catch { managed = false; }
    if (managed) {
      emitSignIn(mode, 'idle');
      vscode.window.showInformationMessage('AutoDev: The AutoDev app runs this folder\'s office connection. Change it in the app.');
      return;
    }
  }

  if (mode === 'paste') {
    await connectOfficeByUrl(context, deps);
    return;
  }

  let issuer = mode === 'memory' ? syntheticMemIssuer : pixelOfficeIssuer;
  const scope: OAuthScope = mode === 'memory' ? 'memory' : 'office';
  if (mode === 'office-custom') {
    const typed = await vscode.window.showInputBox({
      title: 'AutoDev: Self-hosted Pixel Office',
      prompt: 'https address of the office. A local office can be http://127.0.0.1.',
      placeHolder: 'https://office.example',
      ignoreFocusOut: true,
      validateInput: (value) => {
        try {
          issuerOrigin(value);
          return undefined;
        } catch (err) {
          return err instanceof Error ? err.message : 'Enter an http(s) address.';
        }
      },
    });
    if (typed === undefined) {
      emitSignIn('office-custom', 'idle');
      return;
    }
    issuer = issuerOrigin(typed);
  }
  await startOAuthSignIn(context, scope, issuer, deps, mode);
}

async function connectOfficeByUrl(context: vscode.ExtensionContext, deps: ConnectDeps): Promise<void> {
  const { log, onConnected } = deps;
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    emitSignIn('paste', 'failed', 'Open a folder first.');
    vscode.window.showWarningMessage('AutoDev: Open a workspace folder before connecting to an office.');
    return;
  }

  const input = await vscode.window.showInputBox({
    title: 'AutoDev: Connect to Office',
    prompt: 'Paste a pixel-office setup URL or a WebSocket URL to bind this workspace.',
    placeHolder: 'https://office.example/api/offices/<slug>/agents/<id>/credentials?sig=…   or   wss://host?token=…&endpoint=…',
    ignoreFocusOut: true,
    validateInput: (value) => {
      const v = value.trim();
      if (!v) { return 'Enter a setup URL or a WebSocket URL.'; }
      let u: URL;
      try { u = new URL(v); } catch { return 'That is not a valid URL.'; }
      if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) {
        return 'URL must start with https://, http://, wss://, or ws://.';
      }
      return undefined;
    },
  });

  if (input === undefined) { emitSignIn('paste', 'idle'); return; } // user cancelled
  const url = input.trim();
  emitSignIn('paste', 'pending');
  const isWs = url.startsWith('ws://') || url.startsWith('wss://');

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'AutoDev: Connecting to office…' },
    async () => {
      try {
        // An explicit Connect undoes a prior `autodev deprovision` opt-out
        // (disabledBuiltinMcp: ["pixel-office"]). The CLI option covers a bind
        // to a different wsUrl; clearOfficeMcpOptOut covers a same-URL
        // reconnect, which the CLI deliberately leaves alone for unattended
        // re-binds but is a deliberate user action here.
        if (isWs) {
          // Plain office WS URL: parse + save + MCP sync (settings loader derives
          // serverBaseUrl/serverApiKey/webhookSlug from the URL).
          applyWsUrl(root, url, { reenableOfficeMcp: true });
        } else {
          // Signed setup URL: fetch credentials, then save + MCP sync.
          await applySetupUrl(root, url, { reenableOfficeMcp: true });
        }
        if (clearOfficeMcpOptOut(root)) {
          ConfigManager.syncProjectMcpServers(root);
          log('Re-enabled the pixel-office MCP server (was deprovisioned)');
        }
        // A pasted invite is not an OAuth token. Drop the stored office secret
        // so the next loop start does not write the old OAuth key back over it.
        // Do not revoke: that key is the agent's own key.
        await clearCurrentOfficeSecret(context, root);
        protectCredentialCopies(root);
        // Re-read the just-written settings to name the office in the toast.
        const s = loadSettings();
        // A setup URL names the office web app (origin + /offices/<slug>/) for
        // "Open office"; a WebSocket URL does not. Origin and slugs only.
        const hint = isWs ? undefined : webHintFromSetupUrl(url, s.webhookSlug);
        await context.workspaceState.update(OFFICE_WEB_HINT_STATE_KEY, hint);
        const slug = s.webhookSlug || 'office';
        emitSignIn('paste', 'connected', 'Connected.');
        onConnected(); // refresh the sidebar so SERVER/status shows connected
        log(`Connected to office (endpoint: ${slug})`);
        vscode.window.showInformationMessage(`AutoDev: Connected to office ${slug}`);
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const msg = redactUrls(raw, url);
        emitSignIn('paste', 'failed', redactOAuthText(msg));
        log(`Connect to office failed: ${msg}`);
        vscode.window.showErrorMessage(`AutoDev: Failed to connect to office — ${msg}`);
      }
    },
  );
}
