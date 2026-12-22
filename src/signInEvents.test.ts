import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { clearSignIn, emitSignIn, latestSignIn, onSignIn, resetSignInEventsForTests, targetOfMode, type SignInEvent } from './signInEvents.ts';

test.beforeEach(() => resetSignInEventsForTests());

test('modes map to their card', () => {
  assert.equal(targetOfMode('office'), 'office');
  assert.equal(targetOfMode('office-custom'), 'office');
  assert.equal(targetOfMode('paste'), 'office');
  assert.equal(targetOfMode('memory'), 'memory');
});

test('the last event per card is kept until cleared, and listeners all hear it', () => {
  const heard: SignInEvent[] = [];
  const sub = onSignIn((e) => heard.push(e));
  onSignIn(() => { throw new Error('a broken listener'); });
  emitSignIn('office', 'pending');
  emitSignIn('memory', 'failed', 'Sign-in timed out.');
  assert.equal(heard.length, 2);
  assert.equal(latestSignIn('office')?.phase, 'pending');
  assert.equal(latestSignIn('memory')?.message, 'Sign-in timed out.');
  clearSignIn('office');
  assert.equal(latestSignIn('office'), undefined);
  sub.dispose();
  emitSignIn('paste', 'connected');
  assert.equal(heard.length, 2);
  assert.equal(latestSignIn('office')?.mode, 'paste');
});
