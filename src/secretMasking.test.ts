import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  isSecretEnvName,
  MASKED_SECRET,
  MaskedInputError,
  maskMcpForWebview,
  maskSettingsForWebview,
  planSettingsSave,
  resolveSecretInput,
  isBareToken,
  restoreMaskedEnv,
  restoreMaskedMcp,
  settingsSecretFlags,
} from './secretMasking.ts';

const KEY = 'agt_0123456789abcdef0123456789abcdef';
const NEW_KEY = 'agt_fedcba9876543210fedcba9876543210';
const WS = `wss://app.pixeloffice.org/ws?token=${KEY}&endpoint=bob`;
const NEW_WS = `wss://app.pixeloffice.org/ws?token=${NEW_KEY}&endpoint=new`;

/** A bound folder as loadSettingsForRoot returns it (derived fields included). */
const FORM = { fromForm: true };

const BOUND = {
  wsUrl: WS, serverBaseUrl: 'wss://app.pixeloffice.org/ws', serverApiKey: KEY, webhookSlug: 'bob',
  agentId: '42', loopInterval: 30,
};

function rejects(fn: () => unknown, field: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof MaskedInputError);
    assert.equal(err.field, field);
    assert.equal(err.message.includes(KEY) || err.message.includes(NEW_KEY), false, 'the error carries a key');
    return true;
  });
}

// ── outbound ───────────────────────────────────────────────────────────────

test('settings: the invite URL and keys go out masked, with "is set" flags', () => {
  const out = maskSettingsForWebview({ ...BOUND, apiKey: KEY });
  assert.equal(JSON.stringify(out).includes(KEY), false, 'a key reached the webview');
  assert.equal(out.wsUrl, MASKED_SECRET);
  assert.equal(out.webhookSlug, 'bob');
  assert.deepEqual(settingsSecretFlags({ ...BOUND, apiKey: KEY }), { wsUrl: true, serverApiKey: true, officeWsUrl: false, apiKey: true });
});

test('MCP: Authorization headers and secret-looking env values go out masked; others do not', () => {
  const saved = {
    syntheticmem: { type: 'http', url: 'https://syntheticmem.com/api/mcp', headers: { Authorization: `Bearer ${KEY}`, 'X-Other': 'keep' } },
    'mcp-atlassian': { command: 'uvx', env: { JIRA_URL: 'https://x.atlassian.net', JIRA_USERNAME: 'me', JIRA_API_TOKEN: KEY, CONFLUENCE_API_TOKEN: KEY } },
    'zerolib-email': { command: 'uvx', env: { MCP_EMAIL_SERVER_PASSWORD: KEY, MCP_EMAIL_SERVER_IMAP_PORT: '993' } },
    custom: { command: 'node', env: { OPENAI_API_KEY: KEY, CLIENT_SECRET: KEY, DEBUG: '1' } },
  };
  const out = maskMcpForWebview(saved) as Record<string, { env?: Record<string, string>; headers?: Record<string, string> }>;
  assert.equal(JSON.stringify(out).includes(KEY), false, 'a secret reached the webview');
  assert.equal(out.syntheticmem.headers?.Authorization, `Bearer ${MASKED_SECRET}`);
  assert.equal(out.syntheticmem.headers?.['X-Other'], 'keep');
  assert.equal(out['mcp-atlassian'].env?.JIRA_URL, 'https://x.atlassian.net');
  assert.equal(out['mcp-atlassian'].env?.JIRA_API_TOKEN, MASKED_SECRET);
  assert.equal(out['zerolib-email'].env?.MCP_EMAIL_SERVER_IMAP_PORT, '993');
  assert.equal(out.custom.env?.DEBUG, '1');
  for (const name of ['JIRA_API_TOKEN', 'MCP_EMAIL_SERVER_PASSWORD', 'OPENAI_API_KEY', 'CLIENT_SECRET', 'KEY', 'TOKEN', 'DB_PASSWD']) {
    assert.equal(isSecretEnvName(name), true, name);
  }
  for (const name of ['JIRA_URL', 'KEYBOARD_LAYOUT', 'TOKENIZER', 'MCP_EMAIL_SERVER_IMAP_PORT']) {
    assert.equal(isSecretEnvName(name), false, name);
  }
  // Unchanged round trip.
  assert.equal(JSON.stringify(restoreMaskedMcp(saved, out)) === JSON.stringify(saved), true, 'Save All & Sync changed a saved secret');
});

// ── the invite link (Settings) ─────────────────────────────────────────────

test('invite link: the mask keeps the binding; binding fields never come from the post', () => {
  const { next, binding } = planSettingsSave(BOUND, { ...maskSettingsForWebview(BOUND), loopInterval: 9 });
  assert.deepEqual(binding, { kind: 'keep' });
  assert.equal(next.wsUrl === WS && next.serverApiKey === KEY, true);
  assert.equal(next.loopInterval, 9);
});

test('invite link: pasted after the mask (caret at the end) binds the pasted link, never the mix', () => {
  const { next, binding } = planSettingsSave(BOUND, { wsUrl: MASKED_SECRET + NEW_WS }, FORM);
  assert.equal(binding.kind, 'bind');
  assert.equal(binding.kind === 'bind' && binding.wsUrl === NEW_WS, true);
  assert.equal(JSON.stringify(next).includes(MASKED_SECRET), false, 'the mask would be saved');
  // Pasted before the mask works the same way.
  const before = planSettingsSave(BOUND, { wsUrl: NEW_WS + MASKED_SECRET }, FORM);
  assert.equal(before.binding.kind === 'bind' && before.binding.wsUrl === NEW_WS, true);
});

test('invite link: a mixed value that is not a link, or a broken mask, is refused at the field', () => {
  rejects(() => planSettingsSave(BOUND, { wsUrl: MASKED_SECRET + 'oops' }, FORM), 'wsUrl');
  rejects(() => planSettingsSave(BOUND, { wsUrl: '•••••••' + NEW_WS }, FORM), 'wsUrl');
  // Not a WebSocket invite link at all.
  rejects(() => planSettingsSave(BOUND, { wsUrl: 'https://office.example/api/offices/zeta/agents/9/credentials?sig=x' }, FORM), 'wsUrl');
});

test('invite link: clearing a saved link means Disconnect; clearing nothing changes nothing', () => {
  assert.deepEqual(planSettingsSave(BOUND, { wsUrl: '' }, FORM).binding, { kind: 'disconnect' });
  // The save itself keeps the binding: Disconnect (after its confirm) removes it.
  assert.equal(planSettingsSave(BOUND, { wsUrl: '' }, FORM).next.wsUrl === WS, true);
  assert.deepEqual(planSettingsSave({ loopInterval: 30 }, { wsUrl: '' }, FORM).binding, { kind: 'keep' });
  // A quick toggle posting stale state (wsUrl '' from before a sign-in) never disconnects or binds.
  assert.deepEqual(planSettingsSave(BOUND, { wsUrl: '', autoCompact: true }).binding, { kind: 'keep' });
  assert.deepEqual(planSettingsSave(BOUND, { wsUrl: NEW_WS }).binding, { kind: 'keep' });
});

test('a stale settings post after Disconnect does not write binding fields back', () => {
  const afterDisconnect = { loopInterval: 30, wsUrl: '', serverBaseUrl: '', serverApiKey: '', webhookSlug: '' };
  // The webview still holds the masked state from before the Disconnect.
  const stale = { ...maskSettingsForWebview(BOUND), autoCompact: true };
  const { next, binding } = planSettingsSave(afterDisconnect, stale);
  assert.deepEqual(binding, { kind: 'keep' });
  assert.equal(next.serverBaseUrl, '');
  assert.equal(next.webhookSlug, '');
  assert.equal((next as Record<string, unknown>).agentId, undefined);
  assert.equal(next.autoCompact, true);
});

// ── the SyntheticMem key and MCP fields ────────────────────────────────────

test('SyntheticMem key: pasted after the mask keeps the new key; a broken mix is refused', () => {
  assert.equal(resolveSecretInput(MASKED_SECRET + NEW_KEY, undefined, isBareToken, 'mcpSynthmem_key', 'The agent key') === NEW_KEY, true);
  assert.equal(resolveSecretInput(MASKED_SECRET, KEY, isBareToken, 'mcpSynthmem_key', 'The agent key') === KEY, true);
  rejects(() => resolveSecretInput(MASKED_SECRET + 'x', undefined, isBareToken, 'mcpSynthmem_key', 'The agent key'), 'mcpSynthmem_key');
  rejects(() => resolveSecretInput('••••' + NEW_KEY, undefined, isBareToken, 'mcpSynthmem_key', 'The agent key'), 'mcpSynthmem_key');
});

test('MCP Authorization header: pasted after the mask keeps the new bearer; a broken mix is refused', () => {
  const saved = { remote: { type: 'http', url: 'https://x', headers: { Authorization: `Bearer ${KEY}` } } };
  const pasted = restoreMaskedMcp(saved, { remote: { type: 'http', url: 'https://x', headers: { Authorization: `Bearer ${MASKED_SECRET}${NEW_KEY}` } } });
  assert.equal((pasted.remote as { headers: Record<string, string> }).headers.Authorization === `Bearer ${NEW_KEY}`, true);
  rejects(() => restoreMaskedMcp(saved, { remote: { type: 'http', url: 'https://x', headers: { Authorization: `Bearer ${MASKED_SECRET}x` } } }), 'remote.headers.Authorization');
  // A masked header with nothing saved is dropped, never written as the mask.
  const orphan = restoreMaskedMcp({}, { other: { type: 'http', url: 'https://x', headers: { Authorization: `Bearer ${MASKED_SECRET}` } } });
  assert.deepEqual((orphan.other as { headers: Record<string, string> }).headers, {});
});

test('MCP env (Jira token, e-mail password, custom KEY=VALUE): pasted after the mask keeps the new value', () => {
  const saved = { 'mcp-atlassian': { command: 'uvx', env: { JIRA_URL: 'https://x', JIRA_API_TOKEN: KEY } } };
  const out = restoreMaskedMcp(saved, { 'mcp-atlassian': { command: 'uvx', env: { JIRA_URL: 'https://x', JIRA_API_TOKEN: MASKED_SECRET + NEW_KEY } } });
  assert.equal((out['mcp-atlassian'] as { env: Record<string, string> }).env.JIRA_API_TOKEN === NEW_KEY, true);
  rejects(() => restoreMaskedMcp(saved, { 'mcp-atlassian': { command: 'uvx', env: { JIRA_API_TOKEN: '••••••' } } }), 'mcp-atlassian.env.JIRA_API_TOKEN');
  // The e-mail test resolves the masked password against the saved entry.
  const env = restoreMaskedEnv({ MCP_EMAIL_SERVER_PASSWORD: KEY }, { MCP_EMAIL_SERVER_PASSWORD: MASKED_SECRET, MCP_EMAIL_SERVER_IMAP_HOST: 'imap.x' }, 'zerolib-email');
  assert.equal(env.MCP_EMAIL_SERVER_PASSWORD === KEY, true);
  assert.equal(env.MCP_EMAIL_SERVER_IMAP_HOST, 'imap.x');
});
