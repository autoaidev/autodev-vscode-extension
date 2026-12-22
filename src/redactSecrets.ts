// ---------------------------------------------------------------------------
// One redactor for text a person can read: the MCP doctor panel, its output
// channel, headlines, toasts, and OAuth errors.
//
// The shapes match autodev-cli `src/core/redactSecrets.ts` (specific prefixes
// before generic ones, minimum lengths so ordinary words survive). Every
// prefix has a `(?<![A-Za-z0-9])` lookbehind, so a name such as
// `task-master-ai` or a folder such as `desk-booking` is not a key.
// `code: 1` is a status, not a secret. Newlines are kept; redactOAuthText
// collapses them before calling this.
// ---------------------------------------------------------------------------

const SECRET_MASK = '***';

interface RedactPattern {
  re: RegExp;
  replacement: string;
}

// Compiled once. Specific shapes run before the generic `sk-` rule.
const PATTERNS: readonly RedactPattern[] = [
  { re: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{15,}/g, replacement: 'sk-ant-REDACTED' },
  { re: /(?<![A-Za-z0-9])(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{20,}/g, replacement: 'stripe_REDACTED' },
  { re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9]{20,}/g, replacement: 'sk-REDACTED' },
  { re: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g, replacement: 'github_pat_REDACTED' },
  { re: /(?<![A-Za-z0-9])gh[oprsu]_[A-Za-z0-9]{20,}/g, replacement: 'gh_REDACTED' },
  { re: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/g, replacement: 'glpat-REDACTED' },
  { re: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{25,}/g, replacement: 'AIza_REDACTED' },
  { re: /(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]{20,}/g, replacement: 'xoxX-REDACTED' },
  { re: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/g, replacement: 'AKIA_REDACTED' },
  { re: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, replacement: 'eyJ.REDACTED.JWT' },
  { re: /([Bb]earer\s+)[A-Za-z0-9._~+/=-]{20,}/g, replacement: '$1REDACTED_BEARER' },
  { re: /(x-api-key\s*[:=]\s*)(?:"[^"]+"|'[^']+'|\S+)/gi, replacement: '$1REDACTED' },
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: '-----REDACTED_PRIVATE_KEY-----' },
  { re: /("[Pp]ass(?:word|wd)"\s*:\s*")[^"\\]+(")/g, replacement: '$1REDACTED$2' },
  { re: /("api[_-]?key"\s*:\s*")[^"\\]+(")/gi, replacement: '$1REDACTED$2' },
  { re: /("(?:access_token|refresh_token|id_token|auth_token|api_token|token)"\s*:\s*")[^"\\]{8,}(")/gi, replacement: '$1REDACTED$2' },
  { re: /([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|API[_-]?KEY|PASSWORD|PASSWD)[A-Z0-9_]*\s*[:=]\s*["']?)[A-Za-z0-9/_+.=-]{15,}/g, replacement: '$1REDACTED' },
  { re: /(?<![A-Za-z0-9])agt_[A-Za-z0-9]{16,}/g, replacement: 'agt_REDACTED' },
  { re: /(?<![A-Za-z0-9])pat_[A-Za-z0-9]{16,}/g, replacement: 'pat_REDACTED' },
  { re: /(?<![A-Za-z0-9])msk_[A-Za-z0-9._-]{16,}/g, replacement: 'msk_REDACTED' },
];

// `scheme://user:password@host` — keep the user, mask the password.
const URL_USERINFO_PASS = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/?#@]*:)[^\s/?#@]+@/gi;
// `scheme://<long-token>@host` (a token used as the username).
const URL_USERINFO_TOKEN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s:/?#@]{16,}@/gi;
const URL_PARAM = /([?&;#])([^=&#\s?]+)=([^&#\s]*)/g;

const SECRET_PARAM = /token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|access[_-]?key|credential|authorization|cookie|signature|key$|^(?:key|pass|pwd|pw|auth|code|sig|jwt|pat|session|sid|apikey)$/i;

/** An OAuth `code` value. A small integer (`code: 1`) is a status, not a secret. */
const OAUTH_CODE = /\b(code)(["']?\s*[:=]\s*["']?)(?!\d+\b)([^\s&"',}]{3,})/gi;

function maskUrlParams(text: string): string {
  return text.replace(URL_PARAM, (whole, sep: string, name: string, val: string) => {
    if (!val) { return whole; }
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch { /* keep the raw name */ }
    return SECRET_PARAM.test(decoded) ? `${sep}${name}=${SECRET_MASK}` : whole;
  });
}

/** Replace credential-shaped text. Safe to run twice. Does not collapse newlines. */
export function redactSecrets(text: string): string {
  if (!text) { return text; }
  let out = text;
  for (const pattern of PATTERNS) {
    out = out.replace(pattern.re, pattern.replacement);
  }
  out = out.replace(URL_USERINFO_PASS, `$1${SECRET_MASK}@`);
  out = out.replace(URL_USERINFO_TOKEN, `$1${SECRET_MASK}@`);
  out = maskUrlParams(out);
  out = out.replace(OAUTH_CODE, '$1$2<redacted>');
  return out;
}
