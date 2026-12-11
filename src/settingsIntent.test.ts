import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { applyLoopResumeDefault, SETTINGS_DEFAULTS } from 'autodev-cli/core/settingsLoader';
import { clearOfficeMcpOptOut, keepExplicitMarker, noteResumeSessionChoice } from './settingsIntent.ts';

function tmpRoot(settings?: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-ext-intent-'));
  if (settings) {
    fs.mkdirSync(path.join(root, '.autodev'));
    fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify(settings, null, 2));
  }
  return root;
}
const readRaw = (root: string) =>
  JSON.parse(fs.readFileSync(path.join(root, '.autodev', 'settings.json'), 'utf8')) as Record<string, unknown>;

test('clearOfficeMcpOptOut removes only pixel-office and keeps other keys', () => {
  const root = tmpRoot({ wsUrl: 'wss://x?token=t&endpoint=e', disabledBuiltinMcp: ['pixel-office', 'playwright'], custom: 1 });
  assert.equal(clearOfficeMcpOptOut(root), true);
  const raw = readRaw(root);
  assert.deepEqual(raw.disabledBuiltinMcp, ['playwright']);
  assert.equal(raw.custom, 1);
  assert.equal(raw.wsUrl, 'wss://x?token=t&endpoint=e');
});

test('clearOfficeMcpOptOut is a no-op when the server is not opted out', () => {
  const root = tmpRoot({ disabledBuiltinMcp: ['playwright'] });
  const before = fs.readFileSync(path.join(root, '.autodev', 'settings.json'), 'utf8');
  assert.equal(clearOfficeMcpOptOut(root), false);
  assert.equal(fs.readFileSync(path.join(root, '.autodev', 'settings.json'), 'utf8'), before);
  assert.equal(clearOfficeMcpOptOut(tmpRoot()), false); // no settings file at all
});

test('keepExplicitMarker takes the marker from disk, never from the payload', () => {
  const disk = { resumeSession: false, _explicit: ['resumeSession'] } as Record<string, unknown>;
  assert.deepEqual(keepExplicitMarker(disk, { resumeSession: false, _explicit: [] }), { resumeSession: false, _explicit: ['resumeSession'] });
  assert.deepEqual(keepExplicitMarker({ a: 1 } as Record<string, unknown>, { a: 2, _explicit: ['x'] }), { a: 2 });
});

test('noteResumeSessionChoice marks only a real change', () => {
  const root = tmpRoot({ ...SETTINGS_DEFAULTS, resumeSession: true });
  assert.equal(noteResumeSessionChoice(root, true, true), false);
  assert.equal(readRaw(root)._explicit, undefined);
  assert.equal(noteResumeSessionChoice(root, true, false), true);
  assert.deepEqual(readRaw(root)._explicit, ['resumeSession']);
});

test('a toggled-off resumeSession survives the loop-start migration', () => {
  // The sidebar writes a full defaults dump with resumeSession=false; without
  // the marker, applyLoopResumeDefault would migrate it to true.
  const root = tmpRoot({ ...SETTINGS_DEFAULTS, resumeSession: true });
  fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({ ...SETTINGS_DEFAULTS, resumeSession: false }, null, 2));
  noteResumeSessionChoice(root, true, false);
  const r = applyLoopResumeDefault(root);
  assert.equal(r.resumeSession, false);
  assert.equal(readRaw(root).resumeSession, false);
});

test('control: an unmarked defaults-dump false IS migrated (the bug the marker prevents)', () => {
  const root = tmpRoot({ ...SETTINGS_DEFAULTS, resumeSession: false });
  assert.equal(applyLoopResumeDefault(root).resumeSession, true);
});
