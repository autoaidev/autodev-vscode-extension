import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  isSecretEnvName,
  isSecretKey,
  shouldMaskField,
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
  // A masked header with nothing saved to match is refused ("paste it again"), never dropped or written as the mask.
  rejects(() => restoreMaskedMcp({}, { other: { type: 'http', url: 'https://x', headers: { Authorization: `Bearer ${MASKED_SECRET}` } } }), 'other.headers.Authorization');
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

// ── review round 3 ─────────────────────────────────────────────────────────

test('a bullet in a value that was never masked is saved as is (Save All & Sync and the e-mail test)', () => {
  const saved = {
    srv: { type: 'http', url: 'https://x', headers: { Authorization: `Bearer ${KEY}`, 'X-Title': '• My agent' }, env: { PROMPT_PREFIX: '• ' } },
  };
  // The webview got these two unmasked and posts them back unchanged, next to the masked bearer.
  const posted = maskMcpForWebview(saved);
  assert.equal((posted.srv as { headers: Record<string, string> }).headers['X-Title'], '• My agent');
  const back = restoreMaskedMcp(saved, posted) as typeof saved;
  assert.equal(back.srv.headers['X-Title'], '• My agent');
  assert.equal(back.srv.env.PROMPT_PREFIX, '• ');
  assert.equal(back.srv.headers.Authorization === `Bearer ${KEY}`, true);
  // A new bullet value typed into an ordinary field is kept too.
  const typed = restoreMaskedMcp(saved, { srv: { ...posted.srv as object, env: { PROMPT_PREFIX: '•• ' } } }) as typeof saved;
  assert.equal(typed.srv.env.PROMPT_PREFIX, '•• ');
  // The e-mail test: an ordinary value with a bullet next to a masked password.
  const env = restoreMaskedEnv({ MCP_EMAIL_SERVER_PASSWORD: KEY, MCP_EMAIL_SERVER_FULL_NAME: '• Ops' }, { MCP_EMAIL_SERVER_PASSWORD: MASKED_SECRET, MCP_EMAIL_SERVER_FULL_NAME: '• Ops' }, 'zerolib-email');
  assert.equal(env.MCP_EMAIL_SERVER_FULL_NAME, '• Ops');
  assert.equal(env.MCP_EMAIL_SERVER_PASSWORD === KEY, true);
});

test('renaming a custom server keeps its masked secrets (restored by the name it was sent under)', () => {
  const saved = { srv: { command: 'node', args: ['s.js'], env: { API_KEY: KEY, DEBUG: '1' }, headers: { Authorization: `Bearer ${KEY}` } } };
  const posted = maskMcpForWebview(saved) as Record<string, unknown>;
  const renamed = { srv2: posted.srv };
  const back = restoreMaskedMcp(saved, renamed, { srv2: 'srv' }) as Record<string, { env: Record<string, string>; headers: Record<string, string> }>;
  assert.equal(back.srv2.env.API_KEY === KEY, true, 'the env secret was dropped on rename');
  assert.equal(back.srv2.headers.Authorization === `Bearer ${KEY}`, true, 'the bearer was dropped on rename');
  assert.equal(back.srv2.env.DEBUG, '1');
  // Without the original name the secret cannot be matched: refuse, never drop it silently.
  rejects(() => restoreMaskedMcp(saved, renamed), 'srv2.headers.Authorization');
  rejects(() => restoreMaskedMcp({ srv: { command: 'node', env: { API_KEY: KEY } } }, { srv2: { command: 'node', env: { API_KEY: MASKED_SECRET } } }), 'srv2.env.API_KEY');
  assert.throws(() => restoreMaskedMcp(saved, renamed), /Paste it again/);
});

test('secret names follow the deployer rules (McpSecretNames.php)', () => {
  const secret = ['API_KEY', 'STRIPE_KEY', 'serviceAccountKey', 'JIRA_API_TOKEN', 'CONFLUENCE_API_TOKEN', 'MCP_EMAIL_SERVER_PASSWORD',
    'CLIENT_SECRET', 'DB_PASS', 'MYSQL_PWD', 'GOOGLE_CREDENTIALS', 'SESSION_COOKIE', 'DATABASE_DSN', 'BASIC_AUTH', 'githubPat',
    'KEY', 'TOKEN', 'PASSWD', 'Authorization', 'X-Api-Key', 'PRIVATE_KEY', 'SESSION_ID', 'CONNECTION_STRING'];
  const visible = ['SORT_KEY', 'PRIMARY_KEY', 'PARTITION_KEY', 'CACHE_KEY', 'sortKey', 'PUBLIC_KEY', 'KEYBOARD_LAYOUT', 'AUTHOR',
    'PATH', 'TOKEN_PATH', 'tokenFile', 'CREDENTIAL_PATH', 'page_token', 'NEXT_PAGE_TOKEN', 'TOKENIZER', 'TOKEN_URL', 'apiKeyHelper',
    'JIRA_URL', 'MCP_EMAIL_SERVER_IMAP_PORT', 'X-Title', 'PROMPT_PREFIX', 'COMPASS', 'SPINNER'];
  for (const name of secret) { assert.equal(isSecretKey(name), true, name); }
  for (const name of visible) { assert.equal(isSecretKey(name), false, name); }
  assert.equal(isSecretEnvName('DB_PASS'), true);
  // A number under a count name stays visible; a string under it is still a secret.
  assert.equal(shouldMaskField('MAX_TOKENS', '4096'), false);
  assert.equal(shouldMaskField('PASSWORD_MIN_LENGTH', '12'), false);
  assert.equal(shouldMaskField('MAX_TOKENS', 'abc-def'), true);
  // A well-known credential is masked whatever its name.
  assert.equal(shouldMaskField('DEBUG_HEADER', 'ghp_0123456789abcdefABCDEF'), true);
  assert.equal(shouldMaskField('PACKAGE', 'sk-learn'), false);
  assert.equal(shouldMaskField('API_KEY', ''), false);
});

test('invite link: with no saved link, a value with a bullet is just not an invite link', () => {
  assert.throws(() => planSettingsSave({ loopInterval: 30 }, { wsUrl: '• wss://x' }, FORM), /not an office invite link/);
});
