import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { MemoryConnection, OfficeConnection } from './connectionState.ts';
import { handleConnectionMessage, switchOfficeChoices, type ConnectionDeps } from './connectionMessages.ts';
import { emitSignIn, latestSignIn, resetSignInEventsForTests, type SignInMode } from './signInEvents.ts';

const CONNECTED: OfficeConnection = {
  connected: true,
  source: 'sign-in',
  setup: 'folder',
  managed: false,
  officeSlug: 'acme',
  officeName: 'Acme HQ',
  agentSlug: 'bob',
  host: 'app.pixeloffice.org',
  officeUrl: 'https://app.pixeloffice.org/office/acme',
  tokenHint: 'agt_…9f2c',
  selfHosted: false,
  status: 'offline',
  statusLabel: 'Offline',
  canDisconnect: true,
  onlineElsewhere: false,
  canRestart: false,
};

const NOT_CONNECTED: OfficeConnection = {
  connected: false, setup: 'folder', managed: false, selfHosted: false,
  status: 'offline', statusLabel: 'Not connected', canDisconnect: false,
  onlineElsewhere: false, canRestart: false,
};

const MANAGED: OfficeConnection = { ...CONNECTED, managed: true, canDisconnect: false, setup: 'attached' };

const MEM_OAUTH: MemoryConnection = { connected: true, off: false, source: 'sign-in', agentName: 'Ada', statusLabel: 'Connected' };
const MEM_KEY: MemoryConnection = { connected: true, off: false, source: 'key', statusLabel: 'Connected' };

interface Fake {
  deps: ConnectionDeps;
  calls: string[];
  notes: Array<[string, string]>;
  confirms: Array<{ message: string; detail: string }>;
}

function fake(over: Partial<ConnectionDeps> & { officeState?: OfficeConnection; officeAfter?: OfficeConnection; memoryState?: MemoryConnection; confirmAnswer?: boolean; loop?: boolean; stopDuringConnect?: boolean } = {}): Fake {
  const calls: string[] = [];
  const notes: Array<[string, string]> = [];
  const confirms: Array<{ message: string; detail: string }> = [];
  let loop = over.loop ?? false;
  let connectedOnce = false;
  const deps: ConnectionDeps = {
    workspaceRoot: () => '/work/project',
    runConnect: (mode) => {
      calls.push(`connect:${mode}`);
      connectedOnce = true;
      if (over.stopDuringConnect) { loop = false; }
      return Promise.resolve();
    },
    pickOfficeMode: () => { calls.push('pick'); return Promise.resolve('paste' as SignInMode); },
    cancelSignIn: () => { calls.push('cancel'); return false; },
    office: () => Promise.resolve(connectedOnce && over.officeAfter ? over.officeAfter : (over.officeState ?? CONNECTED)),
    memory: () => Promise.resolve(over.memoryState ?? MEM_OAUTH),
    memoryKept: () => { calls.push('memoryKept'); return Promise.resolve(); },
    restartLoop: () => { calls.push('restartLoop'); return Promise.resolve(); },
    openExternal: (url) => { calls.push(`open:${url}`); return Promise.resolve(true); },
    confirm: (message, detail) => { confirms.push({ message, detail }); calls.push('confirm'); return Promise.resolve(over.confirmAnswer ?? true); },
    loopActive: () => loop,
    stopLoop: () => { calls.push('stopLoop'); loop = false; return Promise.resolve(); },
    disconnectOffice: () => { calls.push('disconnectOffice'); return Promise.resolve({ settingsChanged: true }); },
    checkDisconnect: () => undefined,
    disconnectMemory: () => { calls.push('disconnectMemory'); return Promise.resolve({ revoked: true }); },
    afterMemoryRemoved: () => { calls.push('afterMemoryRemoved'); return Promise.resolve(); },
    refresh: () => { calls.push('refresh'); return Promise.resolve(); },
    checkMcp: () => { calls.push('checkMcp'); return Promise.resolve(); },
    notify: (kind, text) => { notes.push([kind, text]); },
    ...over,
  };
  return { deps, calls, notes, confirms };
}

test.beforeEach(() => resetSignInEventsForTests());

test('a message that is not a card message is left to the sidebar switch', async () => {
  const f = fake();
  assert.equal(await handleConnectionMessage({ command: 'saveSettings' }, f.deps), false);
  assert.equal(await handleConnectionMessage(null, f.deps), false);
  assert.equal(await handleConnectionMessage('signInOffice', f.deps), false);
  assert.deepEqual(f.calls, []);
});

test('sign-in buttons run Connect with their mode, then re-render', async () => {
  // (office state CONNECTED is a plain folder: not managed)
  for (const [command, mode] of [
    ['signInOffice', 'office'],
    ['signInOfficeCustom', 'office-custom'],
    ['pasteOfficeInvite', 'paste'],
    ['signInMemory', 'memory'],
  ] as const) {
    const f = fake();
    assert.equal(await handleConnectionMessage({ command }, f.deps), true);
    assert.deepEqual(f.calls, [`connect:${mode}`, 'refresh']);
  }
});

test('retry repeats only a known mode', async () => {
  const ok = fake();
  await handleConnectionMessage({ command: 'retrySignIn', mode: 'office-custom' }, ok.deps);
  assert.deepEqual(ok.calls, ['connect:office-custom', 'refresh']);
  const bad = fake();
  await handleConnectionMessage({ command: 'retrySignIn', mode: 'rm -rf' }, bad.deps);
  assert.deepEqual(bad.calls, ['refresh']);
});

test('a Connect that throws shows as a failed sign-in at the card', async () => {
  const f = fake({ runConnect: () => Promise.reject(new Error('boom token=agt_abcdef0123456789')) });
  await handleConnectionMessage({ command: 'signInOffice' }, f.deps);
  const event = latestSignIn('office');
  assert.equal(event?.phase, 'failed');
  assert.equal(event?.message?.includes('agt_abcdef0123456789'), false, 'the error text kept a token');
});

test('a folder the AutoDev app manages refuses office sign-in, paste, retry and switch (Settings button too)', async () => {
  for (const msg of [
    { command: 'signInOffice' }, { command: 'signInOfficeCustom' }, { command: 'pasteOfficeInvite' },
    { command: 'retrySignIn', mode: 'office' }, { command: 'switchOffice' },
  ]) {
    const f = fake({ officeState: MANAGED });
    await handleConnectionMessage(msg, f.deps);
    assert.deepEqual(f.calls, ['refresh'], JSON.stringify(msg));
    assert.equal(f.notes[0][0], 'info');
    assert.match(f.notes[0][1], /AutoDev app/);
  }
  // SyntheticMem is not the app's: still allowed.
  const mem = fake({ officeState: MANAGED });
  await handleConnectionMessage({ command: 'signInMemory' }, mem.deps);
  assert.deepEqual(mem.calls, ['connect:memory', 'refresh']);
  // A managed folder with no binding yet may sign in.
  const unbound = fake({ officeState: { ...NOT_CONNECTED, managed: true, setup: 'attached' } });
  await handleConnectionMessage({ command: 'signInOffice' }, unbound.deps);
  assert.deepEqual(unbound.calls, ['connect:office', 'refresh']);
});

test('switch office while the loop runs: confirm, switch, then restart in the new office', async () => {
  const carol: OfficeConnection = { ...CONNECTED, agentSlug: 'carol', tokenHint: 'agt_…beef' };
  const f = fake({ loop: true, officeAfter: carol });
  await handleConnectionMessage({ command: 'switchOffice' }, f.deps);
  assert.deepEqual(f.calls, ['confirm', 'pick', 'connect:paste', 'restartLoop', 'refresh']);
  assert.match(f.confirms[0].detail, /stops the agent running in this window/);

  const declined = fake({ loop: true, confirmAnswer: false, officeAfter: carol });
  await handleConnectionMessage({ command: 'switchOffice' }, declined.deps);
  assert.deepEqual(declined.calls, ['confirm', 'refresh']);

  // Browser cancelled: the binding did not change, so no restart.
  const unchanged = fake({ loop: true });
  await handleConnectionMessage({ command: 'switchOffice' }, unchanged.deps);
  assert.deepEqual(unchanged.calls, ['confirm', 'pick', 'connect:paste', 'refresh']);

  // Not running: no confirm, no restart.
  const idle = fake({ officeAfter: carol });
  await handleConnectionMessage({ command: 'switchOffice' }, idle.deps);
  assert.deepEqual(idle.calls, ['pick', 'connect:paste', 'refresh']);
});

test('Restart agent (card shows "Restart to switch") confirms, then restarts', async () => {
  const stale: OfficeConnection = { ...CONNECTED, status: 'stale', statusLabel: 'Restart to switch', canRestart: true };
  const f = fake({ officeState: stale, loop: true });
  await handleConnectionMessage({ command: 'restartAgent' }, f.deps);
  assert.deepEqual(f.calls, ['confirm', 'restartLoop', 'refresh']);
  const no = fake({ officeState: stale, loop: true, confirmAnswer: false });
  await handleConnectionMessage({ command: 'restartAgent' }, no.deps);
  assert.deepEqual(no.calls, ['confirm', 'refresh']);
  const nothing = fake({ loop: true });
  await handleConnectionMessage({ command: 'restartAgent' }, nothing.deps);
  assert.deepEqual(nothing.calls, ['refresh']);
});

test('switch office asks how, and does nothing when the picker is closed', async () => {
  const f = fake();
  await handleConnectionMessage({ command: 'switchOffice' }, f.deps);
  assert.deepEqual(f.calls, ['pick', 'connect:paste', 'refresh']);
  const closed = fake({ pickOfficeMode: () => Promise.resolve(undefined) });
  await handleConnectionMessage({ command: 'switchOffice' }, closed.deps);
  assert.deepEqual(closed.calls, ['refresh']);
});

test('switch office lists the self-hosted way first for a self-hosted office', () => {
  assert.equal(switchOfficeChoices(CONNECTED)[0].mode, 'office');
  assert.equal(switchOfficeChoices({ ...CONNECTED, selfHosted: true })[0].mode, 'office-custom');
  assert.equal(switchOfficeChoices(CONNECTED).length, 3);
});

test('cancel aborts a waiting sign-in, or clears a stale spinner when none is waiting', async () => {
  emitSignIn('memory', 'pending');
  const f = fake();
  await handleConnectionMessage({ command: 'cancelSignIn', target: 'memory' }, f.deps);
  assert.deepEqual(f.calls, ['cancel', 'refresh']);
  assert.equal(latestSignIn('memory'), undefined);

  emitSignIn('office', 'pending');
  const running = fake({ cancelSignIn: () => true });
  await handleConnectionMessage({ command: 'cancelSignIn', target: 'office' }, running.deps);
  assert.equal(latestSignIn('office')?.phase, 'pending', 'the flow itself reports the cancel');
});

test('open office uses this folder\'s resolved URL, never one from the webview', async () => {
  const f = fake();
  await handleConnectionMessage({ command: 'openOffice', url: 'https://evil.example/' }, f.deps);
  assert.deepEqual(f.calls, ['open:https://app.pixeloffice.org/office/acme', 'refresh']);

  const js = fake({ officeState: { ...CONNECTED, officeUrl: 'javascript:alert(1)' } });
  await handleConnectionMessage({ command: 'openOffice' }, js.deps);
  assert.deepEqual(js.calls, ['refresh']);
  assert.equal(js.notes[0][0], 'warn');

  const none = fake({ officeState: NOT_CONNECTED });
  await handleConnectionMessage({ command: 'openOffice' }, none.deps);
  assert.deepEqual(none.calls, ['refresh']);
});

test('disconnect asks first and does nothing on No', async () => {
  const f = fake({ confirmAnswer: false });
  await handleConnectionMessage({ command: 'disconnectOffice' }, f.deps);
  assert.deepEqual(f.calls, ['confirm', 'refresh']);
  assert.match(f.confirms[0].message, /Disconnect this folder from Acme HQ\?/);
});

test('disconnect stops a running loop before it clears the binding', async () => {
  const f = fake({ loop: true });
  await handleConnectionMessage({ command: 'disconnectOffice' }, f.deps);
  assert.deepEqual(f.calls, ['confirm', 'stopLoop', 'disconnectOffice', 'refresh']);
  assert.deepEqual(f.notes, [['info', 'AutoDev: Disconnected from Acme HQ.']]);
  assert.match(f.confirms[0].detail, /stops the agent running in this window, and the task it is working on/);
  const idle = fake();
  await handleConnectionMessage({ command: 'disconnectOffice' }, idle.deps);
  assert.equal(/task it is working on/.test(idle.confirms[0].detail), false);
});

test('disconnect warns when another process is online with this agent (same staleness rule as the card)', async () => {
  const f = fake({ officeState: { ...CONNECTED, status: 'online', onlineElsewhere: true } });
  await handleConnectionMessage({ command: 'disconnectOffice' }, f.deps);
  assert.match(f.confirms[0].detail, /Stop it there too/);
  // Online in this window is not "elsewhere"; a stale lock resolves to onlineElsewhere: false.
  const own = fake({ officeState: { ...CONNECTED, status: 'online' }, loop: true });
  await handleConnectionMessage({ command: 'disconnectOffice' }, own.deps);
  assert.equal(/Stop it there too/.test(own.confirms[0].detail), false);
  const stale = fake({ officeState: { ...CONNECTED, status: 'offline', onlineElsewhere: false } });
  await handleConnectionMessage({ command: 'disconnectOffice' }, stale.deps);
  assert.equal(/Stop it there too/.test(stale.confirms[0].detail), false);
});

test('disconnect refuses a folder managed by the AutoDev app, and skips a folder with no office', async () => {
  const managed = fake({ officeState: { ...CONNECTED, managed: true, canDisconnect: false, setup: 'attached' } });
  await handleConnectionMessage({ command: 'disconnectOffice' }, managed.deps);
  assert.deepEqual(managed.calls, ['refresh']);
  assert.equal(managed.notes[0][0], 'info');

  const none = fake({ officeState: NOT_CONNECTED });
  await handleConnectionMessage({ command: 'disconnectOffice' }, none.deps);
  assert.deepEqual(none.calls, ['refresh']);
});

test('a failed disconnect reports a redacted error and still re-renders', async () => {
  const f = fake({ disconnectOffice: () => Promise.reject(new Error('cannot write wss://x/ws?token=agt_secret0123456789abc')) });
  await handleConnectionMessage({ command: 'disconnectOffice' }, f.deps);
  assert.equal(f.notes[0][0], 'error');
  assert.equal(f.notes[0][1].includes('agt_secret0123456789abc'), false);
  assert.equal(f.calls.at(-1), 'refresh');
});

test('memory disconnect (card button or header checkbox) confirms, removes, re-syncs and says so', async () => {
  for (const command of ['disconnectMemory', 'disableSyntheticmem']) {
    const f = fake();
    await handleConnectionMessage({ command }, f.deps);
    assert.deepEqual(f.calls, ['confirm', 'disconnectMemory', 'afterMemoryRemoved', 'refresh']);
    assert.match(f.confirms[0].detail, /revokes the key/);
    assert.deepEqual(f.notes, [['info', 'AutoDev: SyntheticMem memory server removed.']]);
  }
  const pasted = fake({ memoryState: MEM_KEY });
  await handleConnectionMessage({ command: 'disconnectMemory' }, pasted.deps);
  assert.match(pasted.confirms[0].detail, /stays valid/);
  // No: nothing removed, and the Tools tab is re-sent so the header box shows on again.
  const kept = fake({ confirmAnswer: false });
  await handleConnectionMessage({ command: 'disableSyntheticmem' }, kept.deps);
  assert.deepEqual(kept.calls, ['confirm', 'memoryKept', 'refresh']);
  const warned = fake({ disconnectMemory: () => Promise.resolve({ revoked: false, warning: 'offline' }) });
  await handleConnectionMessage({ command: 'disconnectMemory' }, warned.deps);
  assert.equal(warned.notes[0][0], 'warn');
});

test('no folder open: disconnect does nothing but re-render', async () => {
  const f = fake({ workspaceRoot: () => undefined });
  await handleConnectionMessage({ command: 'disconnectOffice' }, f.deps);
  await handleConnectionMessage({ command: 'disconnectMemory' }, f.deps);
  assert.deepEqual(f.calls, ['refresh', 'refresh']);
});

test('connectionsReady only re-renders (the webview asks once it has loaded)', async () => {
  const f = fake();
  assert.equal(await handleConnectionMessage({ command: 'connectionsReady' }, f.deps), true);
  assert.deepEqual(f.calls, ['refresh']);
});

test('Check MCP setup runs the doctor command and re-renders; a failure is redacted', async () => {
  const f = fake();
  assert.equal(await handleConnectionMessage({ command: 'checkMcpSetup' }, f.deps), true);
  assert.deepEqual(f.calls, ['checkMcp', 'refresh']);
  const broken = fake({
    checkMcp: () => { throw new Error('failed with agt_abcdefghijklmnop in the message'); },
  });
  assert.equal(await handleConnectionMessage({ command: 'checkMcpSetup' }, broken.deps), true);
  assert.equal(broken.notes.some(([kind, text]) => kind === 'error' && !text.includes('agt_abcdefghijklmnop')), true);
  assert.equal(broken.calls.includes('refresh'), true);
  const body = '0123456789abcdef';
  const msk = 'msk_' + body + body;
  const token = 'tok' + body;
  const memory = fake({
    checkMcp: () => { throw new Error(`down ${msk} wss://mem.example/ws?token=${token}&endpoint=bob and &token=${token}`); },
  });
  await handleConnectionMessage({ command: 'checkMcpSetup' }, memory.deps);
  const text = memory.notes.map(([, line]) => line).join('\n');
  assert.equal(text.includes(msk), false, 'the notification kept an msk_ key');
  assert.equal(text.includes(token), false, 'the notification kept a token query');
  assert.equal(text.includes(body), false);
});

test('switch office: an agent stopped during the browser flow is not started again', async () => {
  const carol: OfficeConnection = { ...CONNECTED, agentSlug: 'carol', tokenHint: 'agt_…beef' };
  const f = fake({ loop: true, officeAfter: carol, stopDuringConnect: true });
  await handleConnectionMessage({ command: 'switchOffice' }, f.deps);
  assert.deepEqual(f.calls, ['confirm', 'pick', 'connect:paste', 'refresh']);
});

test('disconnect refuses a settings.json it cannot rewrite before the confirm and before stopping the agent', async () => {
  const f = fake({ loop: true, checkDisconnect: () => '.autodev/settings.json has comments, which AutoDev does not rewrite. Remove these keys by hand: wsUrl.' });
  await handleConnectionMessage({ command: 'disconnectOffice' }, f.deps);
  assert.deepEqual(f.calls, ['refresh'], 'it asked, stopped the agent or disconnected anyway');
  assert.equal(f.notes[0][0], 'error');
  assert.match(f.notes[0][1], /has comments/);
});
