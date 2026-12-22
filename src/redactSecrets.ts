// ---------------------------------------------------------------------------
// One redactor for text a person can read: the MCP doctor panel, its output
// channel, headlines, toasts, and OAuth errors.
//
// Prefixes: agt_, pat_, msk_, sk-, gh* (ghp_, gho_, ghs_, ghu_, ghr_,
// github_pat_), plus the other shapes the doctor already masked.
// Query tokens: ?token= and &token=, and the whole query on an http(s)/ws(s)
// URL. Newlines are kept; redactOAuthText collapses them before calling this.
// ---------------------------------------------------------------------------

const URL_QUERY = /((?:https?|wss?):\/\/[^\s?]+)\?[^\s]*/gi;
// A token left outside a URL, or after a query that was not a full URL.
const TOKEN_QUERY = /([?&](?:access_token|token)=)[^&\s"'<>]*/gi;
const ASSIGNED = /\b(code|access_token|code_verifier|refresh_token|token)["']?\s*[:=]\s*["']?[^\s&"',}]+/gi;
const BEARER = /\bBearer\s+\S+/gi;
// Office, SyntheticMem, and pasted agent keys. Any length after the prefix,
// including the dot, underscore, and dash used in url-safe keys.
const SHORT_PREFIX = /\b(msk|agt|pat)_[A-Za-z0-9._-]+/g;
// Longer well-known shapes. github_pat_ is listed before gh[pours]_ so the
// longer prefix wins. Punctuation does not count toward the 6-character
// minimum, so a sentence ending ("sk-learn.") stays a package name.
const LONG_PREFIX = /(?:github_pat_|gh[pours]_|sk-|xox[abp]-|glpat-|AKIA)[A-Za-z0-9._-]+/g;
const LONG_HEAD = /^(?:github_pat_|gh[pours]_|sk-|xox[abp]-|glpat-|AKIA)/;

function maskLongSecret(match: string): string {
  const alnum = match.replace(LONG_HEAD, '').replace(/[^A-Za-z0-9]/g, '');
  return alnum.length >= 6 ? '***' : match;
}

/** Replace credential-shaped text. Safe to run twice. Does not collapse newlines. */
export function redactSecrets(text: string): string {
  return text
    .replace(URL_QUERY, '$1?<redacted>')
    .replace(TOKEN_QUERY, '$1<redacted>')
    .replace(ASSIGNED, '$1=<redacted>')
    .replace(BEARER, 'Bearer <redacted>')
    .replace(LONG_PREFIX, maskLongSecret)
    .replace(SHORT_PREFIX, '$1_<redacted>');
}
