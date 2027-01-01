import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_MODEL_OPTIONS, claudeModelOptions } from './claudeModels.ts';
import { planSettingsSave } from './secretMasking.ts';
import { loadSettingsForRoot } from 'autodev-cli/core/settingsLoader';

const dir = dirname(fileURLToPath(import.meta.url));

const CURRENT = [
  'claude-fable-5-2',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
];
const STILL_SERVED = [
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-sonnet-5',
  'claude-haiku-4-5',
];

test('Claude menu lists the current family, then models that are still served', () => {
  const ids = CLAUDE_MODEL_OPTIONS.map((option) => option.id);
  assert.deepEqual(ids, ['', ...CURRENT, ...STILL_SERVED]);
  assert.equal(CLAUDE_MODEL_OPTIONS[0].label, 'Default');
  for (const id of CURRENT) {
    const row = CLAUDE_MODEL_OPTIONS.find((option) => option.id === id);
    assert.ok(row);
    assert.match(row.label, /\(1M\)$/);
  }
  assert.equal(
    CLAUDE_MODEL_OPTIONS.find((option) => option.id === 'claude-haiku-4-5')?.label,
    'Haiku 4.5 (200K)',
  );
});

test('every Claude row names its context window: 1M except Haiku 4.5 (200K)', () => {
  const labels = new Map(CLAUDE_MODEL_OPTIONS.map((option) => [option.id, option.label]));
  assert.equal(labels.get('claude-opus-5'), 'Opus 5 (1M)');
  assert.equal(labels.get('claude-opus-4-8'), 'Opus 4.8 (1M)');
  assert.equal(labels.get('claude-sonnet-5'), 'Sonnet 5 (1M)');
  for (const option of CLAUDE_MODEL_OPTIONS) {
    if (option.id === '') {continue;}
    const expected = option.id === 'claude-haiku-4-5' ? '(200K)' : '(1M)';
    assert.ok(option.label.endsWith(` ${expected}`), `${option.id} label "${option.label}" should end with ${expected}`);
  }
});

test('ids are exact Claude Code ids: hyphenated, no date suffix, no dots', () => {
  for (const option of CLAUDE_MODEL_OPTIONS) {
    if (option.id === '') {continue;}
    assert.match(option.id, /^claude-(fable|opus|sonnet|haiku)-\d+(-\d)?$/, option.id);
    assert.equal(/-\d{8}$/.test(option.id), false, `${option.id} has a date suffix`);
  }
});

test('README and CHANGELOG state the same context windows as the menu', () => {
  const readme = readFileSync(join(dir, '..', 'README.md'), 'utf8');
  const changelog = readFileSync(join(dir, '..', 'CHANGELOG.md'), 'utf8');
  const readmeLine = readme.split('\n').find((line) => line.startsWith('The Claude menu offers')) ?? '';
  assert.ok(readmeLine.includes('`claude-sonnet-5` (1M), and `claude-haiku-4-5` (200K)'), readmeLine);
  for (const id of [...CURRENT, ...STILL_SERVED]) {assert.ok(readmeLine.includes(`\`${id}\``), `README lists ${id}`);}
  const entry = changelog.split('\n').find((line) => line.includes('**Claude model menu.**')) ?? '';
  assert.ok(entry.includes('Opus 5, Opus 4.8, Sonnet 5 (1M), and Haiku 4.5 (200K)'), entry);
});

test('a saved legacy Claude id stays selectable and is not rewritten', () => {
  for (const saved of ['opus', 'sonnet', 'sonnet-1m', 'opus-1m', 'haiku', 'best', 'claude-opus-4-6']) {
    const options = claudeModelOptions(saved);
    assert.equal(options.at(-1)?.id, saved);
    assert.equal(options.at(-1)?.label, `${saved} (saved)`);
    assert.equal(options.filter((option) => option.id === saved).length, 1);
    assert.deepEqual(options.slice(0, -1).map((option) => option.id), CLAUDE_MODEL_OPTIONS.map((option) => option.id));
  }
});

test('a settings file with a legacy claudeModel still loads unchanged', () => {
  for (const saved of ['opus', 'sonnet-1m', 'best', 'claude-opus-4-6', 'claude-sonnet-4-6']) {
    const root = mkdtempSync(join(tmpdir(), 'claude-model-'));
    try {
      mkdirSync(join(root, '.autodev'), { recursive: true });
      writeFileSync(join(root, '.autodev', 'settings.json'), JSON.stringify({ provider: 'claude-cli', claudeModel: saved }));
      const settings = loadSettingsForRoot(root);
      assert.equal(settings.claudeModel, saved);
      assert.equal(claudeModelOptions(settings.claudeModel).at(-1)?.id, saved);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a settings-form save keeps a legacy claudeModel', () => {
  const saved = { claudeModel: 'opus', loopInterval: 30, copilotModel: 'claude-opus-4.7' };
  const posted = { loopInterval: 45, copilotModel: 'claude-opus-4.7' };
  const { next } = planSettingsSave(saved, posted, { fromForm: true });
  assert.equal(next.claudeModel, 'opus');
  assert.equal(next.copilotModel, 'claude-opus-4.7');
  // A quick toggle resends the whole settings object, legacy id included.
  const toggled = planSettingsSave(saved, { ...saved, loopInterval: 60 }, { fromForm: false }).next;
  assert.equal(toggled.claudeModel, 'opus');
});

test('a current id or an empty override does not add a duplicate row', () => {
  assert.equal(claudeModelOptions('').length, CLAUDE_MODEL_OPTIONS.length);
  assert.equal(claudeModelOptions('claude-opus-5-5').length, CLAUDE_MODEL_OPTIONS.length);
  assert.equal(claudeModelOptions(undefined).length, CLAUDE_MODEL_OPTIONS.length);
  assert.equal(claudeModelOptions(null).length, CLAUDE_MODEL_OPTIONS.length);
});

test('the sidebar renders Claude rows from the host list without innerHTML', () => {
  const src = readFileSync(join(dir, 'sidebar.ts'), 'utf8');
  const start = src.indexOf("var claudeModelSel=document.getElementById('claudeModelSelect')");
  assert.ok(start > 0);
  const slice = src.slice(start, start + 1600);
  assert.match(slice, /state\.claudeModelOptions/);
  assert.match(slice, /replaceChildren\(\)/);
  assert.match(slice, /textContent/);
  assert.equal(slice.includes('innerHTML'), false);
  assert.match(src, /claudeModelOptions\(settings\.claudeModel\)/);
});

test('package.json does not publish a model enum', () => {
  const pkg = JSON.parse(readFileSync(join(dir, '..', 'package.json'), 'utf8')) as {
    contributes?: { configuration?: unknown };
  };
  assert.equal(pkg.contributes?.configuration, undefined);
});
