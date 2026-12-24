import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { MemoryConnection, OfficeConnection } from './connectionState.ts';
import { renderMemoryBadge, renderMemoryPanel, renderOfficeCard } from './sidebarConnectionCards.ts';
import type { SignInEvent } from './signInEvents.ts';

const CONNECTED: OfficeConnection = {
  connected: true,
  source: 'sign-in',
  setup: 'folder',
  managed: false,
  officeSlug: 'acme',
  officeName: 'Acme HQ',
  agentSlug: 'acme-bob',
  agentName: 'Bob',
  host: 'app.pixeloffice.org',
  officeUrl: 'https://app.pixeloffice.org/office/acme',
  tokenHint: 'agt_…9f2c',
  selfHosted: false,
  status: 'online',
  statusLabel: 'Online',
  canDisconnect: true,
  onlineElsewhere: false,
  canRestart: false,
};

const NONE: OfficeConnection = {
  connected: false, setup: 'folder', managed: false, selfHosted: false,
  status: 'offline', statusLabel: 'Not connected', canDisconnect: false,
  onlineElsewhere: false, canRestart: false,
};

function event(over: Partial<SignInEvent>): SignInEvent {
  return { target: 'office', mode: 'office', phase: 'pending', at: 0, ...over };
}

function actions(html: string): string[] {
  return [...html.matchAll(/data-oc-action="([^"]+)"/g)].map((m) => m[1]);
}

function assertCspSafe(html: string): void {
  assert.equal(/\sstyle=/.test(html), false, 'inline style attributes are blocked by the webview CSP');
  assert.equal(/<script|\son[a-z]+=/i.test(html), false, 'no script or inline handlers in card HTML');
}

test('office card, not connected: help line, Sign in, Self-hosted, Paste invite link', () => {
  const html = renderOfficeCard(NONE, undefined);
  assert.match(html, /Not connected/);
  assert.match(html, /app\.pixeloffice\.org/);
  assert.deepEqual(actions(html), ['signInOffice', 'signInOfficeCustom', 'pasteOfficeInvite']);
  assertCspSafe(html);
});

test('office card, no folder open: nothing (the Tasks list says Open Folder)', () => {
  assert.equal(renderOfficeCard(NONE, undefined, false), '');
  assert.equal(renderOfficeCard(undefined, undefined), '');
});

test('office card, sign-in pending: spinner and Cancel instead of the buttons', () => {
  const html = renderOfficeCard(NONE, event({ phase: 'pending' }));
  assert.match(html, /oc-spin/);
  assert.match(html, /role="status"/);
  assert.deepEqual(actions(html), ['cancelSignIn']);
  const paste = renderOfficeCard(NONE, event({ mode: 'paste', phase: 'pending' }));
  assert.deepEqual(actions(paste), [], 'a paste connect has no browser to cancel');
});

test('office card, cancelled or timed out: the reason and Try again with the same mode', () => {
  const html = renderOfficeCard(NONE, event({ mode: 'office-custom', phase: 'failed', message: 'Sign-in timed out.' }));
  assert.match(html, /role="alert"/);
  assert.match(html, /Sign-in timed out\./);
  assert.match(html, /data-oc-action="retrySignIn" data-mode="office-custom"/);
  assert.match(renderOfficeCard(NONE, event({ phase: 'cancelled' })), /Sign-in cancelled\./);
});

test('office card ignores a SyntheticMem sign-in', () => {
  const html = renderOfficeCard(NONE, event({ target: 'memory', mode: 'memory', phase: 'pending' }));
  assert.deepEqual(actions(html), ['signInOffice', 'signInOfficeCustom', 'pasteOfficeInvite']);
});

test('office card, MCP only: names the character and keeps the loop as a second agent', () => {
  const html = renderOfficeCard({
    ...CONNECTED,
    viaMcp: true,
    status: 'unknown',
    statusLabel: 'Via MCP',
    statusHint: 'Connected as Bob via MCP (no loop)',
  }, undefined);
  assert.match(html, /oc-status oc-unknown"/);
  assert.match(html, />Via MCP</);
  assert.match(html, /oc-lead">Connected as Bob via MCP \(no loop\)</);
  assert.match(html, /oc-hint">Starting the loop runs a second agent alongside your session\./);
  assert.equal(html.includes('Press Start agent'), false);
  assert.equal(html.includes('Not running'), false);
  const nasty = renderOfficeCard({
    ...CONNECTED,
    viaMcp: true,
    status: 'unknown',
    statusLabel: 'Via MCP',
    statusHint: 'Connected as <b>x</b> via MCP (no loop)',
  }, undefined);
  assert.equal(nasty.includes('<b>'), false);
  assert.match(nasty, /Connected as &lt;b&gt;x&lt;\/b&gt; via MCP \(no loop\)/);
  assertCspSafe(html);
  assertCspSafe(nasty);
});

test('office card, connected: says so plainly, names office, agent, server, key hint, live status', () => {
  const html = renderOfficeCard(CONNECTED, undefined);
  assert.match(html, /Online in <strong>Acme HQ<\/strong>/);
  assert.match(html, /<dt>Agent<\/dt><dd>Bob <span class="oc-muted">\(acme-bob\)<\/span><\/dd>/);
  // A name that only differs in case from the slug is shown once.
  assert.match(renderOfficeCard({ ...CONNECTED, agentSlug: 'bob' }, undefined), /<dt>Agent<\/dt><dd>Bob<\/dd>/);
  assert.match(html, /<dt>Server<\/dt><dd>app\.pixeloffice\.org<\/dd>/);
  assert.match(html, /agt_…9f2c/);
  assert.match(html, /oc-status oc-online/);
  assert.match(html, />Online</);
  assert.deepEqual(actions(html), ['openOffice', 'switchOffice', 'disconnectOffice']);
  assert.match(html, /class="oc-link oc-link-danger" data-oc-action="disconnectOffice"/, 'Disconnect is the quiet tertiary action');
  assertCspSafe(html);
});

test('office card, connected without names: falls back to the host', () => {
  const html = renderOfficeCard({ ...CONNECTED, officeName: undefined, officeSlug: undefined, agentName: undefined, source: 'settings' }, undefined);
  assert.match(html, /Online in the office at <strong>app\.pixeloffice\.org<\/strong>/);
  assert.equal(html.includes('<dt>Server</dt>'), false, 'the host is not repeated');
  assert.match(html, /from settings/);
});

test('office card, managed by the app: no Switch or Disconnect, says where to change it', () => {
  const html = renderOfficeCard({ ...CONNECTED, managed: true, canDisconnect: false, setup: 'attached', note: 'Managed by the AutoDev app. Change or disconnect it there.' }, undefined);
  assert.deepEqual(actions(html), ['openOffice']);
  assert.match(html, /Managed by the AutoDev app/);
});

test('office card, switching office: spinner replaces the actions; a failure offers Try again', () => {
  assert.deepEqual(actions(renderOfficeCard(CONNECTED, event({ phase: 'pending' }))), ['cancelSignIn']);
  const failed = renderOfficeCard(CONNECTED, event({ mode: 'paste', phase: 'failed', message: 'Setup endpoint returned an error' }));
  assert.deepEqual(actions(failed), ['openOffice', 'retrySignIn', 'disconnectOffice']);
});

test('office card escapes server-supplied names', () => {
  const html = renderOfficeCard({ ...CONNECTED, officeName: '<img src=x onerror=alert(1)>', agentName: '"><b>' }, undefined);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('"><b>'), false);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('office card hint and note lines', () => {
  const html = renderOfficeCard({ ...CONNECTED, status: 'offline', statusLabel: 'Offline', statusHint: 'Press Start agent to go online.', note: 'The settings file names a different agent.' }, undefined);
  assert.match(html, /oc-hint">Press Start agent to go online\./);
  assert.match(html, /oc-note">The settings file names a different agent\./);
  assert.match(html, /oc-status oc-offline/);
});

// ── SyntheticMem ───────────────────────────────────────────────────────────

const MEM_SIGNED_IN: MemoryConnection = {
  connected: true, off: false, source: 'sign-in', agentName: 'Ada', host: 'syntheticmem.com', tokenHint: 'agt_…1a2b', statusLabel: 'Connected',
};

test('memory panel, signed in: Connected as the agent, Disconnect, no nudge to sign in again', () => {
  const html = renderMemoryPanel(MEM_SIGNED_IN, undefined);
  assert.match(html, /Connected as <strong>Ada<\/strong>/);
  assert.match(html, /agt_…1a2b/);
  assert.deepEqual(actions(html), ['toggleMemoryKeyForm', 'disconnectMemory'], 'destructive action last, as on the office card');
  assert.equal(renderMemoryBadge(MEM_SIGNED_IN), '<span class="mcp-badge ok">Connected</span>');
  assertCspSafe(html);
});

test('memory panel, demo key: keeps the demo path, says when it expires, offers sign-in', () => {
  const now = 1_000_000;
  const demo: MemoryConnection = { connected: true, off: false, source: 'demo', host: 'syntheticmem.com', tokenHint: 'agt_…dead', expiresAt: now + 5 * 3_600_000, expired: false, statusLabel: 'Demo key' };
  const html = renderMemoryPanel(demo, undefined, now);
  assert.match(html, /free demo key/);
  assert.match(html, /about 5 h left/);
  assert.deepEqual(actions(html), ['signInMemory', 'toggleMemoryKeyForm', 'disconnectMemory']);
  assert.match(renderMemoryBadge(demo), /Demo key/);
  const expired = renderMemoryPanel({ ...demo, expired: true, statusLabel: 'Demo expired' }, undefined, now + 6 * 3_600_000);
  assert.match(expired, /has expired/);
});

test('memory panel, not connected: Sign in, with spinner and retry states', () => {
  const none: MemoryConnection = { connected: false, off: false, statusLabel: 'Not connected' };
  assert.deepEqual(actions(renderMemoryPanel(none, undefined)), ['signInMemory']);
  assert.equal(renderMemoryBadge(none), '');
  const pending = renderMemoryPanel(none, event({ target: 'memory', mode: 'memory', phase: 'pending' }));
  assert.deepEqual(actions(pending), ['cancelSignIn']);
  assert.match(pending, /data-target="memory"/);
  const failed = renderMemoryPanel(none, event({ target: 'memory', mode: 'memory', phase: 'cancelled', message: 'Sign-in cancelled.' }));
  assert.match(failed, /Sign-in cancelled\./);
  assert.deepEqual(actions(failed), ['retrySignIn']);
});

test('memory panel, switched off: Turn on with the saved key', () => {
  const off: MemoryConnection = { connected: false, off: true, statusLabel: 'Off' };
  assert.deepEqual(actions(renderMemoryPanel(off, undefined)), ['turnOnMemory', 'signInMemory']);
  assert.match(renderMemoryBadge(off), />Off</);
});

test('office card: the first line and the header chip come from one status', () => {
  const cases: Array<[OfficeConnection['status'], string, RegExp]> = [
    ['online', 'Online', /Online in <strong>Acme HQ/],
    ['connecting', 'Connecting…', /Connecting to <strong>Acme HQ<\/strong>…/],
    ['offline', 'Offline', /Linked to <strong>Acme HQ/],
    ['stale', 'Restart to switch', /Linked to <strong>Acme HQ/],
    ['rejected', 'Key rejected', /Linked to <strong>Acme HQ/],
    ['unknown', 'Via the AutoDev app', /Linked to <strong>Acme HQ/],
  ];
  for (const [status, label, lead] of cases) {
    const html = renderOfficeCard({ ...CONNECTED, status, statusLabel: label }, undefined);
    assert.match(html, lead, status);
    assert.match(html, new RegExp(`oc-status oc-${status}"><span class="oc-dot" aria-hidden="true"></span>${label}`), status);
    assert.equal(/Connected to/.test(html), false, 'no "Connected to" next to an Offline chip');
  }
});

test('office card: "Restart to switch" puts Restart agent first; "Key rejected" puts Sign in again first', () => {
  const stale = renderOfficeCard({ ...CONNECTED, status: 'stale', statusLabel: 'Restart to switch', canRestart: true }, undefined);
  assert.deepEqual(actions(stale), ['restartAgent', 'openOffice', 'switchOffice', 'disconnectOffice']);
  assert.match(stale, /class="oc-btn oc-primary" data-oc-action="restartAgent"/);
  assert.match(stale, /class="oc-btn" data-oc-action="openOffice"/, 'one primary only');
  const rejected = renderOfficeCard({ ...CONNECTED, status: 'rejected', statusLabel: 'Key rejected', selfHosted: true }, undefined);
  assert.deepEqual(actions(rejected), ['retrySignIn', 'openOffice', 'switchOffice', 'disconnectOffice']);
  assert.match(rejected, /data-oc-action="retrySignIn" data-mode="office-custom"/);
  // No office web page known: no Open office button.
  assert.deepEqual(actions(renderOfficeCard({ ...CONNECTED, officeUrl: undefined }, undefined)), ['switchOffice', 'disconnectOffice']);
});

test('office card shows the installed extension version, escaped, with a pinned-install tooltip', () => {
  const html = renderOfficeCard(NONE, undefined, true, { extensionVersion: '1.0.397' });
  assert.match(html, /class="oc-ver"[^>]*>v1\.0\.397</);
  assert.match(html, /title="AutoDev 1\.0\.397 — installed extension version\. An older number means this window is running a pinned install\."/);
  assert.equal(actions(html).includes('checkMcpSetup'), false);
  const nasty = renderOfficeCard(CONNECTED, undefined, true, { extensionVersion: '1.0.1"><img src=x>' });
  assert.equal(nasty.includes('<img'), false);
  assert.match(nasty, /v1\.0\.1&quot;&gt;&lt;img src=x&gt;/);
  assertCspSafe(html);
  assertCspSafe(nasty);
});

test('Check MCP setup link appears on the office and SyntheticMem cards only when MCP will not start', () => {
  const broken = { mcpBroken: true };
  assert.ok(actions(renderOfficeCard(NONE, undefined, true, broken)).includes('checkMcpSetup'));
  assert.deepEqual(
    actions(renderOfficeCard(CONNECTED, undefined, true, broken)),
    ['openOffice', 'switchOffice', 'checkMcpSetup', 'disconnectOffice'],
  );
  // A sign-in still in progress keeps the spinner; the link waits.
  assert.equal(actions(renderOfficeCard(NONE, event({ phase: 'pending' }), true, broken)).includes('checkMcpSetup'), false);
  const memory = renderMemoryPanel(
    { connected: true, off: false, source: 'sign-in', agentName: 'Ada', statusLabel: 'Connected' },
    undefined,
    0,
    broken,
  );
  assert.deepEqual(actions(memory), ['toggleMemoryKeyForm', 'checkMcpSetup', 'disconnectMemory']);
  assert.match(memory, />Check MCP setup</);
  const quiet = renderMemoryPanel(
    { connected: false, off: false, statusLabel: 'Not connected' },
    undefined,
  );
  assert.equal(actions(quiet).includes('checkMcpSetup'), false);
  const offPending = renderMemoryPanel(
    { connected: false, off: true, statusLabel: 'Off' },
    event({ target: 'memory', phase: 'pending' }),
    0,
    broken,
  );
  assert.equal(actions(offPending).includes('checkMcpSetup'), false);
  assert.match(offPending, /oc-pending/);
  assertCspSafe(memory);
  assertCspSafe(offPending);
});
