import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  MASKED_SECRET,
  maskMcpForWebview,
  maskSettingsForWebview,
  restoreMaskedMcp,
  restoreMaskedSettings,
  settingsSecretFlags,
} from './secretMasking.ts';

const KEY = 'agt_0123456789abcdef0123456789abcdef';
const WS = `wss://app.pixeloffice.org/ws?token=${KEY}&endpoint=bob`;

test('settings: the invite URL and keys go out masked, with "is set" flags', () => {
  const saved = { wsUrl: WS, serverApiKey: KEY, apiKey: KEY, webhookSlug: 'bob', serverBaseUrl: 'wss://app.pixeloffice.org/ws', loopInterval: 30 };
  const out = maskSettingsForWebview(saved);
  assert.equal(JSON.stringify(out).includes(KEY), false, 'a key reached the webview');
  assert.equal(out.wsUrl, MASKED_SECRET);
  assert.equal(out.webhookSlug, 'bob');
  assert.equal(out.loopInterval, 30);
  assert.deepEqual(settingsSecretFlags(saved), { wsUrl: true, serverApiKey: true, officeWsUrl: false, apiKey: true });
  assert.equal(saved.wsUrl === WS, true, 'masking changed the saved object');
});

test('settings: posting the mask back keeps the saved value; a new value or an empty field wins', () => {
  const saved = { wsUrl: WS, serverApiKey: KEY };
  const kept = restoreMaskedSettings(saved, { wsUrl: MASKED_SECRET, serverApiKey: MASKED_SECRET, loopInterval: 9 });
  assert.equal(kept.wsUrl === WS, true);
  assert.equal(kept.serverApiKey === KEY, true);
  assert.equal(kept.loopInterval, 9);
  assert.equal(restoreMaskedSettings(saved, { wsUrl: 'wss://new/ws?token=t&endpoint=e' }).wsUrl, 'wss://new/ws?token=t&endpoint=e');
  assert.equal(restoreMaskedSettings(saved, { wsUrl: '' }).wsUrl, '');
});

test('MCP: bearer headers go out masked and come back as the saved value', () => {
  const saved = {
    syntheticmem: { type: 'http', url: 'https://syntheticmem.com/api/mcp', headers: { Authorization: `Bearer ${KEY}`, 'X-Other': 'keep' } },
    playwright: { command: 'npx', args: ['@playwright/mcp'] },
  };
  const out = maskMcpForWebview(saved);
  assert.equal(JSON.stringify(out).includes(KEY), false, 'a bearer reached the webview');
  assert.equal((out.syntheticmem as { headers: Record<string, string> }).headers.Authorization, `Bearer ${MASKED_SECRET}`);
  assert.equal((out.syntheticmem as { headers: Record<string, string> }).headers['X-Other'], 'keep');
  const back = restoreMaskedMcp(saved, out);
  assert.equal(JSON.stringify(back) === JSON.stringify(saved), true, 'Save All & Sync changed the saved bearer');
  // A masked header with nothing saved is dropped, never written as the mask.
  const orphan = restoreMaskedMcp({}, { other: { type: 'http', url: 'https://x', headers: { Authorization: `Bearer ${MASKED_SECRET}` } } });
  assert.deepEqual((orphan.other as { headers: Record<string, string> }).headers, {});
});
