import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_MODEL_OPTIONS, claudeModelOptions } from './claudeModels.ts';
import { planSettingsSave } from './secretMasking.ts';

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

test('a saved legacy Claude id stays selectable and is not rewritten', () => {
  for (const saved of ['opus', 'sonnet', 'sonnet-1m', 'opus-1m', 'haiku', 'best', 'claude-opus-4-6']) {
    const options = claudeModelOptions(saved);
    assert.equal(options.at(-1)?.id, saved);
    assert.equal(options.at(-1)?.label, `${saved} (saved)`);
    assert.equal(options.filter((option) => option.id === saved).length, 1);
    assert.deepEqual(options.slice(0, -1).map((option) => option.id), CLAUDE_MODEL_OPTIONS.map((option) => option.id));
  }
});

test('a settings-form save keeps a legacy claudeModel', () => {
  const saved = { claudeModel: 'opus', loopInterval: 30, copilotModel: 'claude-opus-4.7' };
  const posted = { loopInterval: 45, copilotModel: 'claude-opus-4.7' };
  const { next } = planSettingsSave(saved, posted, { fromForm: true });
  assert.equal(next.claudeModel, 'opus');
  assert.equal(next.copilotModel, 'claude-opus-4.7');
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
