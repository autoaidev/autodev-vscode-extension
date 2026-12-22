// ---------------------------------------------------------------------------
// Keep secrets out of the sidebar webview.
//
// The webview gets MASKED_SECRET in place of each saved secret (the office
// invite URL and key, MCP `Authorization` headers, secret-looking MCP env
// values), plus "has value" flags. Posting the mask back means "unchanged":
// the extension keeps the value it has. Real values stay in the extension host.
//
// A value that contains the mask but is not exactly the mask (the user typed
// or pasted next to it) is never saved as it is. resolveSecretInput keeps the
// part after the mask (else before it) when that part is a valid value, and
// otherwise refuses with a MaskedInputError naming the field.
//
// vscode-free, covered by node --test.
// ---------------------------------------------------------------------------

import { parseWsUrl } from 'autodev-cli/core/settingsLoader';

/** Shown and posted back in place of a saved secret. Means "unchanged". */
export const MASKED_SECRET = '••••••••';
const MASK_CHAR = '•';

/** Settings keys that carry the office key: the invite URL (token query), the key, and the CLI aliases. */
export const SETTINGS_SECRET_KEYS: readonly string[] = ['wsUrl', 'serverApiKey', 'officeWsUrl', 'apiKey'];

/**
 * Settings keys that bind a folder to an office. A settings post from the
 * webview never writes these: they come from disk, or from a new invite link
 * applied through the CLI connect code. (Same list as oauthWorkspace's.)
 */
export const BINDING_SETTING_KEYS: readonly string[] = [
  'wsUrl', 'serverBaseUrl', 'serverApiKey', 'webhookSlug',
  'officeWsUrl', 'apiKey', 'slug',
  'agentId',
];

// ── secret names: the same rules as the deployer ───────────────────────────
// Port of agent-vm-deployer app/Services/Connectors/McpSecretNames.php
// (isSecretKey, isCountField, hasTokenPrefix). Keep the tables in step.

const EXACT_WORDS = ['token', 'tokens', 'secret', 'password', 'passwd', 'authorization', 'credential', 'credentials', 'bearer', 'key', 'auth', 'pat'];
const EXACT_COMPOUND = /^(?:api[_-]?key|private[_-]?key)$/i;
const SUBSTRINGS = /token|secret|password|passwd|authorization|api[_-]?key|credential|bearer|private[_-]?key|session[_-]?id|session[_-]?token|connection[_-]?string/i;
const SECRET_LAST_SEGMENTS = ['key', 'keys', 'pass', 'pwd', 'passwd', 'pin', 'pat', 'cookie', 'cookies', 'dsn', 'auth', 'secret', 'secrets', 'token', 'tokens', 'password', 'credential', 'credentials'];
const FILE_OR_PATH_SEGMENTS = ['file', 'path'];
const NON_SECRET_KEY_NAMES = ['sortkey', 'primarykey', 'foreignkey', 'partitionkey', 'cachekey', 'groupkey', 'routingkey', 'idempotencykey', 'hashkey', 'rangekey', 'publickey'];
const NON_SECRET_NAMES = ['apikeyhelper', 'awscredentialexport', 'awsauthrefresh', 'tokenurl', 'tokenizer'];
const COUNT_SEGMENTS = ['max', 'min', 'limit', 'budget', 'count', 'length', 'size'];
const TOKEN_COUNT_QUALIFIERS = ['prompt', 'completion', 'input', 'output', 'total', 'max'];
const TOKEN_VALUE_PREFIXES = ['ghp_', 'gho_', 'ghs_', 'ghu_', 'ghr_', 'github_pat_', 'sk-', 'xoxb-', 'xoxp-', 'xoxa-', 'glpat-', 'AKIA'];

function nameSegments(key: string): string[] {
  const parts = key.split(/[-_.]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean).map((p) => p.toLowerCase());
  return parts.length ? parts : [key.toLowerCase()];
}

function fold(key: string): string {
  return key.replace(/[-_.]/g, '').toLowerCase();
}

/** A name whose value is a secret (env keys, header names, fields). Same as the deployer's isSecretKey. */
export function isSecretKey(key: string): boolean {
  const segments = nameSegments(key);
  const last = segments[segments.length - 1];
  if (segments.length > 1 && FILE_OR_PATH_SEGMENTS.includes(last)) { return false; }
  const folded = fold(key);
  if (folded.includes('pagetoken')) { return false; }
  if (NON_SECRET_NAMES.includes(folded) || NON_SECRET_KEY_NAMES.includes(folded)) { return false; }
  if (EXACT_WORDS.includes(key.toLowerCase()) || EXACT_COMPOUND.test(key) || SUBSTRINGS.test(key)) { return true; }
  return SECRET_LAST_SEGMENTS.includes(last);
}

/** A number under this name is a count or a limit (`MAX_TOKENS`, `PASSWORD_MIN_LENGTH`), not a secret. */
export function isCountField(key: string): boolean {
  const segments = nameSegments(key);
  if (segments.some((segment) => COUNT_SEGMENTS.includes(segment))) { return true; }
  const n = segments.length;
  return n > 1 && segments[n - 1] === 'tokens' && TOKEN_COUNT_QUALIFIERS.includes(segments[n - 2]);
}

/** A well-known credential by its value (`ghp_…`, `sk-…`, `AKIA…`), whatever its name. */
export function hasTokenPrefix(value: string): boolean {
  const v = value.trim();
  return v.length >= 16 && !/\s/.test(v) && TOKEN_VALUE_PREFIXES.some((prefix) => v.startsWith(prefix));
}

/**
 * The extension masks this MCP header or env value before the webview sees
 * it. The same predicate decides, on save, which posted values are masks to
 * resolve; every other value is saved exactly as posted.
 */
export function shouldMaskField(name: string, value: unknown): boolean {
  if (typeof value !== 'string' || !value) { return false; }
  if (isCountField(name) && /^\d+(\.\d+)?$/.test(value.trim())) { return false; }
  return isSecretKey(name) || hasTokenPrefix(value);
}

/** @deprecated name kept for callers: env names use the deployer's rules now. */
export function isSecretEnvName(name: string): boolean {
  return isSecretKey(name);
}

type Json = Record<string, unknown>;

/** A field the user has to fix. `field` names it for an inline message. */
export class MaskedInputError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'MaskedInputError';
    this.field = field;
  }
}

// ── validators ──────────────────────────────────────────────────────────────

/** An office invite link the loop can bind to: ws(s)://…?token=…&endpoint=… */
export function isInviteUrl(value: string): boolean {
  const parsed = parseWsUrl(value.trim());
  return !!parsed && !!parsed.serverBaseUrl && !!parsed.serverApiKey && !!parsed.webhookSlug;
}

/** A bare key or token: one word, no mask characters. */
export function isBareToken(value: string): boolean {
  return /^[^\s•]{8,}$/.test(value);
}

/** An env value: one line, no mask characters (may be short, e.g. a port). */
function isEnvValue(value: string): boolean {
  return value.length > 0 && !/[\r\n•]/.test(value);
}

// ── resolve one posted value ────────────────────────────────────────────────

/**
 * What to save for a masked field.
 * - exactly MASKED_SECRET → `saved` (unchanged);
 * - no mask character → `posted` as is (a new value, or empty);
 * - the mask plus other text → the text after the mask, else before it, when
 *   it passes `valid`; otherwise MaskedInputError. Never the mixed value.
 */
export function resolveSecretInput(
  posted: string,
  saved: string | undefined,
  valid: (value: string) => boolean,
  field: string,
  label: string,
): string | undefined {
  if (posted === MASKED_SECRET) { return saved; }
  if (!posted.includes(MASK_CHAR)) { return posted; }
  const first = posted.indexOf(MASKED_SECRET);
  if (first >= 0) {
    const after = posted.slice(posted.lastIndexOf(MASKED_SECRET) + MASKED_SECRET.length).trim();
    const before = posted.slice(0, first).trim();
    for (const candidate of [after, before]) {
      if (candidate && !candidate.includes(MASK_CHAR) && valid(candidate)) { return candidate; }
    }
  }
  throw new MaskedInputError(field, `${label} still has the hidden saved value (••••) in it. Select the whole field, then paste the new value.`);
}

// ── settings ────────────────────────────────────────────────────────────────

/** A copy of `settings` with every saved secret replaced by MASKED_SECRET. */
export function maskSettingsForWebview<T extends object>(settings: T): T {
  const out = { ...settings } as Json;
  for (const key of SETTINGS_SECRET_KEYS) {
    if (typeof out[key] === 'string' && out[key]) { out[key] = MASKED_SECRET; }
  }
  return out as T;
}

/** Which secrets are saved, for the webview's "a link is saved" hints. */
export function settingsSecretFlags(settings: object): Record<string, boolean> {
  const s = settings as Json;
  const flags: Record<string, boolean> = {};
  for (const key of SETTINGS_SECRET_KEYS) { flags[key] = typeof s[key] === 'string' && !!s[key]; }
  return flags;
}

export type BindingChange =
  | { kind: 'keep' }
  /** The user cleared the saved invite link: run Disconnect (it confirms). */
  | { kind: 'disconnect' }
  /** A new invite link: bind with the CLI connect code. */
  | { kind: 'bind'; wsUrl: string };

/**
 * Plan a settings save from the webview. Every non-binding field comes from
 * the post. The binding never does: it stays as on disk (`saved`), so a stale
 * or masked post cannot rebind or leave junk after a Disconnect. Only the
 * Settings form's own Save (`fromForm`) reads the invite-link field, which
 * decides `binding`; a quick toggle posts the whole (possibly stale) state.
 * Throws MaskedInputError for a field to fix.
 */
export function planSettingsSave<T extends object>(saved: T, posted: object, opts: { fromForm?: boolean } = {}): { next: T; binding: BindingChange } {
  const incoming = { ...(posted as Json) };
  const postedWsUrl = incoming.wsUrl;
  for (const key of BINDING_SETTING_KEYS) { delete incoming[key]; }
  const prev = saved as Json;
  const prevWsUrl = typeof prev.wsUrl === 'string' ? prev.wsUrl : '';
  const prevBound = !!prevWsUrl || (!!prev.serverApiKey && !!prev.serverBaseUrl);
  let binding: BindingChange = { kind: 'keep' };
  if (opts.fromForm && typeof postedWsUrl === 'string' && postedWsUrl !== MASKED_SECRET) {
    if (!postedWsUrl.trim()) {
      if (prevBound) { binding = { kind: 'disconnect' }; }
    } else {
      // Only a field that showed the mask (a link was saved) can hold it.
    const value = (prevWsUrl ? resolveSecretInput(postedWsUrl, prevWsUrl, isInviteUrl, 'wsUrl', 'The invite link') ?? '' : postedWsUrl).trim();
      if (value !== prevWsUrl) {
        if (!isInviteUrl(value)) {
          throw new MaskedInputError('wsUrl', 'That is not an office invite link (wss://…?token=…&endpoint=…). For a setup link, use Paste invite link on the Pixel Office card.');
        }
        binding = { kind: 'bind', wsUrl: value };
      }
    }
  }
  return { next: { ...prev, ...incoming } as T, binding };
}

// ── MCP entries ─────────────────────────────────────────────────────────────

function maskHeaderValue(value: unknown): unknown {
  if (typeof value !== 'string' || !value) { return value; }
  return /^Bearer\s+/i.test(value) ? `Bearer ${MASKED_SECRET}` : MASKED_SECRET;
}

/** A copy of the MCP entries with `Authorization` headers and secret env values masked. */
export function maskMcpForWebview<T extends Record<string, unknown>>(entries: T): T {
  const out: Json = {};
  for (const [name, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') { out[name] = entry; continue; }
    const e = { ...(entry as Json) };
    if (e.headers && typeof e.headers === 'object') {
      const masked: Json = {};
      for (const [header, value] of Object.entries(e.headers as Json)) {
        masked[header] = shouldMaskField(header, value) ? maskHeaderValue(value) : value;
      }
      e.headers = masked;
    }
    if (e.env && typeof e.env === 'object') {
      const masked: Json = {};
      for (const [key, value] of Object.entries(e.env as Json)) {
        masked[key] = shouldMaskField(key, value) ? MASKED_SECRET : value;
      }
      e.env = masked;
    }
    out[name] = e;
  }
  return out as T;
}

function savedPart(saved: Record<string, unknown>, name: string, part: 'headers' | 'env'): Json | undefined {
  const entry = saved[name];
  if (!entry || typeof entry !== 'object') { return undefined; }
  const value = (entry as Json)[part];
  return value && typeof value === 'object' ? value as Json : undefined;
}

function resolveHeader(posted: string, saved: unknown, field: string, label: string): string | undefined {
  const savedValue = typeof saved === 'string' && saved ? saved : undefined;
  if (posted === `Bearer ${MASKED_SECRET}` || posted === MASKED_SECRET) { return savedValue; }
  const bearer = /^Bearer\s+/i.exec(posted);
  const rest = bearer ? posted.slice(bearer[0].length) : posted;
  const savedRest = savedValue ? savedValue.replace(/^Bearer\s+/i, '') : undefined;
  const value = resolveSecretInput(rest, savedRest, isBareToken, field, label);
  if (value === undefined) { return undefined; }
  return bearer ? `Bearer ${value}` : value;
}

function unmatched(field: string, label: string): MaskedInputError {
  return new MaskedInputError(field, `${label} was hidden and could not be matched to its saved value. Paste it again.`);
}

/**
 * One posted value for a field the extension may have masked.
 * - The saved value was masked when sent (shouldMaskField): an exact mask is
 *   the saved value, mask plus a new value keeps the new value, a broken mask
 *   is refused.
 * - It was not masked: the value is saved exactly as posted, bullets and all,
 *   unless it carries the full mask (a masked value from another identity,
 *   e.g. after a rename that could not be matched): refused, never dropped.
 */
function resolveField(
  name: string,
  posted: unknown,
  saved: unknown,
  field: string,
  label: string,
  resolveMasked: (value: string, savedValue: string) => string | undefined,
): unknown {
  if (typeof posted !== 'string') { return posted; }
  const masked = shouldMaskField(name, saved);
  if (!masked) {
    if (posted.includes(MASKED_SECRET)) { throw unmatched(field, label); }
    return posted;
  }
  if (!posted.includes(MASK_CHAR)) { return posted; }
  return resolveMasked(posted, saved as string);
}

/**
 * Put saved values back where the webview posted a mask, keep a new value
 * typed or pasted next to a mask, refuse a mixed value that is not valid,
 * and leave every value that was never masked exactly as posted.
 * `renames` maps a server's posted name to the name it was sent under (a
 * custom card renamed in the webview), so its secrets follow the rename.
 */
export function restoreMaskedMcp<T extends Record<string, unknown>>(
  saved: Record<string, unknown>,
  incoming: T,
  renames: Record<string, string> = {},
): T {
  const out: Json = {};
  for (const [name, entry] of Object.entries(incoming)) {
    if (!entry || typeof entry !== 'object') { out[name] = entry; continue; }
    const savedName = typeof renames[name] === 'string' && renames[name] ? renames[name] : name;
    const e = { ...(entry as Json) };
    if (e.headers && typeof e.headers === 'object') {
      const savedHeaders = savedPart(saved, savedName, 'headers');
      const restored: Json = {};
      for (const [header, value] of Object.entries(e.headers as Json)) {
        const field = `${name}.headers.${header}`;
        const label = `The ${header} header of ${name}`;
        const resolved = resolveField(header, value, savedHeaders?.[header], field, label,
          (v, savedValue) => resolveHeader(v, savedValue, field, label));
        if (resolved !== undefined) { restored[header] = resolved; }
      }
      e.headers = restored;
    }
    if (e.env && typeof e.env === 'object') {
      const savedEnv = savedPart(saved, savedName, 'env');
      const restored: Json = {};
      for (const [key, value] of Object.entries(e.env as Json)) {
        const field = `${name}.env.${key}`;
        const label = `${key} of ${name}`;
        const resolved = resolveField(key, value, savedEnv?.[key], field, label,
          (v, savedValue) => resolveSecretInput(v, savedValue, isEnvValue, field, label));
        if (resolved !== undefined) { restored[key] = resolved; }
      }
      e.env = restored;
    }
    out[name] = e;
  }
  return out as T;
}

/** Env posted for a server test (Email "Test connection"): masks resolved against the saved entry. */
export function restoreMaskedEnv(savedEnv: Record<string, unknown> | undefined, posted: Record<string, unknown>, serverName: string): Record<string, string> {
  const restored = restoreMaskedMcp({ [serverName]: { env: savedEnv ?? {} } }, { [serverName]: { env: posted } });
  const env = (restored[serverName] as { env?: Json }).env ?? {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) { if (typeof value === 'string') { out[key] = value; } }
  return out;
}
