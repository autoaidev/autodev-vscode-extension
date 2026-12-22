// ---------------------------------------------------------------------------
// Keep the office key and MCP bearer keys out of the sidebar webview.
//
// The webview gets MASKED_SECRET in place of each value, plus a "has value"
// flag. It posts the same marker back when the user did not type a new value,
// and the extension then keeps the value it already has. Real values stay in
// the extension host. vscode-free, covered by node --test.
// ---------------------------------------------------------------------------

/** Shown and posted back in place of a saved secret. Means "unchanged". */
export const MASKED_SECRET = '••••••••';

/** Settings keys that carry the office key: the invite URL (token query), the key, and the CLI aliases. */
export const SETTINGS_SECRET_KEYS: readonly string[] = ['wsUrl', 'serverApiKey', 'officeWsUrl', 'apiKey'];

type Json = Record<string, unknown>;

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

/** Put the saved value back wherever the webview posted MASKED_SECRET. Returns a copy. */
export function restoreMaskedSettings<T extends object>(saved: object, incoming: T): T {
  const out = { ...incoming } as Json;
  const prev = saved as Json;
  for (const key of SETTINGS_SECRET_KEYS) {
    if (out[key] === MASKED_SECRET) { out[key] = prev[key]; }
  }
  return out as T;
}

function isMaskedHeader(value: unknown): boolean {
  return typeof value === 'string' && (value === MASKED_SECRET || value === `Bearer ${MASKED_SECRET}`);
}

function maskHeaderValue(value: unknown): unknown {
  if (typeof value !== 'string' || !value) { return value; }
  return /^Bearer\s+/i.test(value) ? `Bearer ${MASKED_SECRET}` : MASKED_SECRET;
}

/** A copy of the MCP entries with every `Authorization` header value masked. */
export function maskMcpForWebview<T extends Record<string, unknown>>(entries: T): T {
  const out: Json = {};
  for (const [name, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') { out[name] = entry; continue; }
    const e = entry as Json;
    const headers = e.headers;
    if (!headers || typeof headers !== 'object') { out[name] = entry; continue; }
    const masked: Json = {};
    for (const [header, value] of Object.entries(headers as Json)) {
      masked[header] = header.toLowerCase() === 'authorization' ? maskHeaderValue(value) : value;
    }
    out[name] = { ...e, headers: masked };
  }
  return out as T;
}

/**
 * Put the saved header values back where the webview posted a masked one. A
 * masked header with nothing saved under that entry and header is dropped.
 */
export function restoreMaskedMcp<T extends Record<string, unknown>>(saved: Record<string, unknown>, incoming: T): T {
  const out: Json = {};
  for (const [name, entry] of Object.entries(incoming)) {
    if (!entry || typeof entry !== 'object') { out[name] = entry; continue; }
    const e = entry as Json;
    const headers = e.headers;
    if (!headers || typeof headers !== 'object') { out[name] = entry; continue; }
    const savedEntry = saved[name];
    const savedHeaders = savedEntry && typeof savedEntry === 'object' ? (savedEntry as Json).headers as Json | undefined : undefined;
    const restored: Json = {};
    for (const [header, value] of Object.entries(headers as Json)) {
      if (!isMaskedHeader(value)) { restored[header] = value; continue; }
      const previous = savedHeaders ? savedHeaders[header] : undefined;
      if (typeof previous === 'string' && previous) { restored[header] = previous; }
    }
    out[name] = { ...e, headers: restored };
  }
  return out as T;
}
