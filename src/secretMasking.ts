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

/** MCP env names whose values are secrets: *_KEY, *_TOKEN, *PASSWORD*, *SECRET* (and a bare KEY/TOKEN). */
export function isSecretEnvName(name: string): boolean {
  return /(^|_)(KEY|TOKEN)$/i.test(name) || /PASSWORD|PASSWD|SECRET/i.test(name);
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
      const value = (resolveSecretInput(postedWsUrl, prevWsUrl, isInviteUrl, 'wsUrl', 'The invite link') ?? '').trim();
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
        masked[header] = header.toLowerCase() === 'authorization' ? maskHeaderValue(value) : value;
      }
      e.headers = masked;
    }
    if (e.env && typeof e.env === 'object') {
      const masked: Json = {};
      for (const [key, value] of Object.entries(e.env as Json)) {
        masked[key] = isSecretEnvName(key) && typeof value === 'string' && value ? MASKED_SECRET : value;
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

/**
 * Put saved values back where the webview posted a mask, keep a new value
 * typed or pasted next to a mask, and refuse (MaskedInputError) a mixed value
 * that is not valid. A masked value with nothing saved is dropped, never
 * written as the mask.
 */
export function restoreMaskedMcp<T extends Record<string, unknown>>(saved: Record<string, unknown>, incoming: T): T {
  const out: Json = {};
  for (const [name, entry] of Object.entries(incoming)) {
    if (!entry || typeof entry !== 'object') { out[name] = entry; continue; }
    const e = { ...(entry as Json) };
    if (e.headers && typeof e.headers === 'object') {
      const savedHeaders = savedPart(saved, name, 'headers');
      const restored: Json = {};
      for (const [header, value] of Object.entries(e.headers as Json)) {
        if (typeof value !== 'string' || !value.includes(MASK_CHAR)) { restored[header] = value; continue; }
        const resolved = resolveHeader(value, savedHeaders?.[header], `${name}.headers.${header}`, `The ${header} header of ${name}`);
        if (resolved) { restored[header] = resolved; }
      }
      e.headers = restored;
    }
    if (e.env && typeof e.env === 'object') {
      const savedEnv = savedPart(saved, name, 'env');
      const restored: Json = {};
      for (const [key, value] of Object.entries(e.env as Json)) {
        if (typeof value !== 'string' || !value.includes(MASK_CHAR)) { restored[key] = value; continue; }
        const previous = savedEnv?.[key];
        const resolved = resolveSecretInput(value, typeof previous === 'string' ? previous : undefined, isEnvValue, `${name}.env.${key}`, `${key} of ${name}`);
        if (resolved !== undefined && resolved !== '') { restored[key] = resolved; }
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
