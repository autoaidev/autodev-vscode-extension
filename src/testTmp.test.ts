import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { makeTmp, withTmp } from './testTmp.ts';

test('withTmp removes the directory when the body throws', async () => {
  let created = '';
  await assert.rejects(
    () => withTmp('autodev-ext-withtmp-', (dir) => {
      created = dir;
      assert.equal(fs.existsSync(dir), true);
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(created.length > 0, true);
  assert.equal(fs.existsSync(created), false);
});

test('makeTmp removes the directory after the test that created it', async (t) => {
  let made = '';
  await t.test('creates it', () => {
    made = makeTmp('autodev-ext-maketmp-');
    assert.equal(fs.statSync(made).isDirectory(), true);
  });
  assert.equal(made.length > 0, true);
  assert.equal(fs.existsSync(made), false);
});
