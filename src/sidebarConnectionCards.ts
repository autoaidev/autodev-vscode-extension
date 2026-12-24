// ---------------------------------------------------------------------------
// Sidebar connection cards: Pixel Office (above the loop bar) and the
// SyntheticMem panel in the Tools tab.
//
// The extension host renders both from connectionState (pure functions below,
// covered by node --test) and posts the HTML in a `connections` message. The
// webview only swaps it in and forwards clicks: every button carries
// `data-oc-action`, handled in connectionMessages.ts. No token reaches this
// HTML; the most it shows is maskToken()'s hint.
//
// No inline style attributes: the webview CSP has no 'unsafe-inline'.
// ---------------------------------------------------------------------------

import type { MemoryConnection, OfficeConnection } from './connectionState';
import type { SignInEvent } from './signInEvents';

export function escHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

type ButtonKind = 'primary' | 'link' | 'danger-link';

function button(action: string, text: string, opts: { kind?: ButtonKind; mode?: string; target?: string; title?: string } = {}): string {
  // Disconnect is a quiet red text action: the rarest choice gets the least weight (a modal confirms it).
  const cls = opts.kind === 'link' ? 'oc-link'
    : opts.kind === 'danger-link' ? 'oc-link oc-link-danger'
    : `oc-btn${opts.kind ? ` oc-${opts.kind}` : ''}`;
  const attrs = [
    `type="button"`,
    `class="${cls}"`,
    `data-oc-action="${escHtml(action)}"`,
    opts.mode ? `data-mode="${escHtml(opts.mode)}"` : '',
    opts.target ? `data-target="${escHtml(opts.target)}"` : '',
    opts.title ? `title="${escHtml(opts.title)}"` : '',
  ].filter(Boolean).join(' ');
  return `<button ${attrs}>${text}</button>`;
}

function facts(rows: Array<[string, string | undefined]>): string {
  const body = rows
    .filter(([, value]) => !!value)
    .map(([term, value]) => `<dt>${escHtml(term)}</dt><dd>${value}</dd>`)
    .join('');
  return body ? `<dl class="oc-facts">${body}</dl>` : '';
}

function pendingRow(event: SignInEvent): string {
  const text = event.mode === 'paste' ? 'Connecting with your invite link…' : 'Waiting for you to finish in the browser…';
  const cancel = event.mode === 'paste' ? '' : button('cancelSignIn', 'Cancel', { kind: 'link', target: event.target });
  return `<div class="oc-pending" role="status"><span class="oc-spin" aria-hidden="true"></span><span>${escHtml(text)}</span>${cancel}</div>`;
}

function problemRow(event: SignInEvent): string {
  const fallback = event.phase === 'cancelled' ? 'Sign-in cancelled.' : 'Sign-in failed.';
  return `<div class="oc-error" role="alert"><span class="oc-error-icon" aria-hidden="true">!</span><span>${escHtml(event.message || fallback)}</span></div>`;
}

/** The event when it is a cancel or a failure (the card shows it and offers a retry). */
function problemOf(event: SignInEvent | undefined): SignInEvent | undefined {
  return event && (event.phase === 'failed' || event.phase === 'cancelled') ? event : undefined;
}

/** The event when the flow is still running (the card shows a spinner). */
function pendingOf(event: SignInEvent | undefined): SignInEvent | undefined {
  return event && event.phase === 'pending' ? event : undefined;
}

function keyFact(hint: string | undefined, origin: string): string | undefined {
  return hint ? `<code>${escHtml(hint)}</code> <span class="oc-muted">· ${escHtml(origin)}</span>` : undefined;
}

function statusChip(status: string, text: string): string {
  return `<span class="oc-status oc-${escHtml(status)}"><span class="oc-dot" aria-hidden="true"></span>${escHtml(text)}</span>`;
}

/** Shown on the card so a window pinned to an old VSIX is obvious without opening the marketplace. */
export interface CardExtras {
  extensionVersion?: string;
  /** The passive MCP check found a server that will not start. */
  mcpBroken?: boolean;
}

function versionMark(version: string | undefined): string {
  if (!version) { return ''; }
  const title = `AutoDev ${version} — installed extension version. An older number means this window is running a pinned install.`;
  return `<span class="oc-ver" title="${escHtml(title)}">v${escHtml(version)}</span>`;
}

function mcpCheckButton(): string {
  return button('checkMcpSetup', 'Check MCP setup', {
    kind: 'link',
    title: 'See why MCP failed to connect, and repair a broken AutoDev install',
  });
}

function officeHead(status: string, text: string, version?: string): string {
  return `<button type="button" class="oc-head" data-oc-toggle aria-expanded="true" aria-controls="ocBody">`
    + `<span class="oc-title">Pixel Office</span>`
    + versionMark(version)
    + statusChip(status, text)
    + `<span class="oc-chev" aria-hidden="true">&#9662;</span></button>`;
}

/**
 * Pixel Office card. `signIn` is the last office sign-in event (spinner,
 * cancelled, failed). Empty when no folder is open: the Tasks list already
 * says "Open a folder".
 */
export function renderOfficeCard(
  conn: OfficeConnection | undefined,
  signIn: SignInEvent | undefined,
  hasWorkspace = true,
  extras: CardExtras = {},
): string {
  if (!hasWorkspace || !conn) { return ''; }
  const event = signIn && signIn.target === 'office' ? signIn : undefined;

  const failed = problemOf(event);
  const pending = pendingOf(event);
  if (!conn.connected) {
    const problem = failed ? problemRow(failed) : '';
    const actions = pending
      ? pendingRow(pending)
      : `<div class="oc-actions">`
        + button(failed ? 'retrySignIn' : 'signInOffice', failed ? 'Try again' : 'Sign in', {
          kind: 'primary',
          mode: failed ? failed.mode : 'office',
          title: 'Opens app.pixeloffice.org in your browser',
        })
        + button('signInOfficeCustom', 'Self-hosted…', { kind: 'link', title: 'Sign in to an office at another address' })
        + button('pasteOfficeInvite', 'Paste invite link', { kind: 'link' })
        + (extras.mcpBroken ? mcpCheckButton() : '')
        + `</div>`;
    return `<div class="oc-card oc-state-none">`
      + officeHead('none', 'Not connected', extras.extensionVersion)
      + `<div class="oc-body" id="ocBody">`
      + `<p class="oc-help">Optional. Run this agent from a shared office you watch in the browser. Sign in opens app.pixeloffice.org.</p>`
      + problem
      + actions
      + `</div></div>`;
  }

  const officeLabel = conn.officeName || conn.officeSlug;
  const lead = conn.viaMcp && conn.statusHint
    ? escHtml(conn.statusHint)
    : leadFor(conn.status, conn.statusLabel, officeLabel
      ? `<strong>${escHtml(officeLabel)}</strong>`
      : conn.host
        ? `the office at <strong>${escHtml(conn.host)}</strong>`
        : 'an office');
  const agent = conn.agentName && conn.agentSlug && conn.agentName.toLowerCase() !== conn.agentSlug.toLowerCase()
    ? `${escHtml(conn.agentName)} <span class="oc-muted">(${escHtml(conn.agentSlug)})</span>`
    : conn.agentName || conn.agentSlug ? escHtml(conn.agentName || conn.agentSlug) : undefined;
  const origin = conn.source === 'sign-in' ? 'from sign-in' : 'from settings';
  const rows = facts([
    ['Agent', agent],
    // The lead already names the host when the office has no name.
    ['Server', conn.host && officeLabel ? escHtml(conn.host) : undefined],
    ['Key', keyFact(conn.tokenHint, origin)],
  ]);
  const hint = conn.viaMcp
    ? `<p class="oc-hint">Starting the loop runs a second agent alongside your session.</p>`
    : (conn.statusHint ? `<p class="oc-hint">${escHtml(conn.statusHint)}</p>` : '');
  const note = conn.note ? `<p class="oc-note">${escHtml(conn.note)}</p>` : '';
  const problem = failed ? problemRow(failed) : '';

  let actions: string;
  if (pending) {
    actions = pendingRow(pending);
  } else {
    // One primary: the fix for a broken state comes first, else Open office.
    const parts: string[] = [];
    let fix = '';
    if (conn.canRestart) {
      fix = button('restartAgent', 'Restart agent', { kind: 'primary', title: 'Stop the agent and start it in this office' });
    } else if (conn.status === 'rejected' && !conn.managed) {
      fix = button('retrySignIn', 'Sign in again', { kind: 'primary', mode: conn.selfHosted ? 'office-custom' : 'office' });
    }
    if (fix) { parts.push(fix); }
    if (conn.officeUrl) { parts.push(button('openOffice', 'Open office &#8599;', { kind: fix ? undefined : 'primary', title: conn.officeUrl })); }
    if (!conn.managed) {
      parts.push(failed
        ? button('retrySignIn', 'Try again', { mode: failed.mode })
        : button('switchOffice', 'Switch office', { title: 'Sign in again, or connect to another office' }));
    }
    if (extras.mcpBroken) { parts.push(mcpCheckButton()); }
    if (conn.canDisconnect) { parts.push(button('disconnectOffice', 'Disconnect', { kind: 'danger-link' })); }
    actions = parts.length ? `<div class="oc-actions">${parts.join('')}</div>` : '';
  }

  return `<div class="oc-card oc-state-${escHtml(conn.status)}">`
    + officeHead(conn.status, conn.statusLabel, extras.extensionVersion)
    + `<div class="oc-body" id="ocBody">`
    + `<p class="oc-lead">${lead}</p>`
    + rows
    + hint
    + note
    + problem
    + actions
    + `</div></div>`;
}

/**
 * The card's first line, from the same status as the header chip, so they
 * never disagree ("Online" vs "Linked to … · Offline").
 */
function leadFor(status: string, statusLabel: string, nameHtml: string): string {
  if (status === 'online') { return `Online in ${nameHtml}`; }
  if (status === 'connecting') {
    return statusLabel === 'Going offline…' ? `Leaving ${nameHtml}` : `Connecting to ${nameHtml}…`;
  }
  return `Linked to ${nameHtml}`;
}

function hoursLeft(expiresAt: number, now: number): string {
  const ms = expiresAt - now;
  if (ms <= 0) { return 'expired'; }
  const hours = Math.ceil(ms / 3_600_000);
  return hours <= 1 ? 'less than an hour left' : `about ${hours} h left`;
}

/** Small status badge for the SyntheticMem accordion header. */
export function renderMemoryBadge(conn: MemoryConnection | undefined): string {
  if (!conn) { return ''; }
  if (conn.connected && conn.source === 'demo') {
    return `<span class="mcp-badge ${conn.expired ? 'miss' : 'unk'}">${escHtml(conn.statusLabel)}</span>`;
  }
  if (conn.connected) { return `<span class="mcp-badge ok">Connected</span>`; }
  if (conn.off) { return `<span class="mcp-badge unk">Off</span>`; }
  return '';
}

/**
 * SyntheticMem connection panel (top of the accordion body). When connected
 * the paste-a-key form below is hidden behind "Use a different key".
 */
export function renderMemoryPanel(
  conn: MemoryConnection | undefined,
  signIn: SignInEvent | undefined,
  now: number = Date.now(),
  extras: CardExtras = {},
): string {
  if (!conn) { return ''; }
  const event = signIn && signIn.target === 'memory' ? signIn : undefined;
  const failed = problemOf(event);
  const pending = pendingOf(event);
  const problem = failed ? problemRow(failed) : '';

  if (conn.connected) {
    const who = conn.agentName
      ? `Connected as <strong>${escHtml(conn.agentName)}</strong>`
      : conn.source === 'demo' ? 'Connected with a free demo key' : 'Connected with your key';
    const origin = conn.source === 'sign-in' ? 'from sign-in' : conn.source === 'demo' ? 'demo key' : 'pasted key';
    const rows = facts([
      ['Server', conn.host ? escHtml(conn.host) : undefined],
      ['Key', keyFact(conn.tokenHint, origin)],
      ['Expires', conn.source === 'demo' && conn.expiresAt ? escHtml(hoursLeft(conn.expiresAt, now)) : undefined],
    ]);
    const note = conn.source === 'demo'
      ? `<p class="oc-note">${conn.expired
        ? 'This demo key has expired, so memory is not saved. Sign in to keep memories permanently.'
        : 'Demo memories are deleted when the key expires. Sign in to keep them.'}</p>`
      : '';
    const parts: string[] = [];
    if (pending) {
      parts.push(pendingRow(pending));
    } else {
      // Same order as the office card: primary, then links, the destructive action last.
      if (conn.source === 'demo') {
        parts.push(button(failed ? 'retrySignIn' : 'signInMemory', failed ? 'Try again' : 'Sign in to keep memories', { kind: 'primary', mode: 'memory' }));
      }
      parts.push(button('toggleMemoryKeyForm', 'Use a different key', { kind: 'link' }));
      if (extras.mcpBroken) { parts.push(mcpCheckButton()); }
      parts.push(button('disconnectMemory', 'Disconnect', { kind: 'danger-link' }));
    }
    const actions = pending ? parts.join('') : `<div class="oc-actions">${parts.join('')}</div>`;
    return `<div class="oc-mem oc-mem-on">`
      + `<p class="oc-lead"><span class="oc-status oc-${conn.expired ? 'offline' : 'online'}"><span class="oc-dot" aria-hidden="true"></span></span>${who}</p>`
      + rows + note + problem + actions
      + `</div>`;
  }

  if (conn.off) {
    const actions = pending
      ? pendingRow(pending)
      : `<div class="oc-actions">`
        + button('turnOnMemory', 'Turn on', { kind: 'primary' })
        + button('signInMemory', 'Sign in instead', { kind: 'link' })
        + (extras.mcpBroken ? mcpCheckButton() : '')
        + `</div>`;
    return `<div class="oc-mem oc-mem-off">`
      + `<p class="oc-help">SyntheticMem is off for this folder. Your key is still saved.</p>`
      + problem
      + actions
      + `</div>`;
  }

  const actions = pending
    ? pendingRow(pending)
    : `<div class="oc-actions">`
      + button(failed ? 'retrySignIn' : 'signInMemory', failed ? 'Try again' : 'Sign in', {
        kind: 'primary',
        mode: 'memory',
        title: 'Opens syntheticmem.com in your browser',
      })
      + (extras.mcpBroken ? mcpCheckButton() : '')
      + `</div>`;
  return `<div class="oc-mem oc-mem-none">`
    + `<p class="oc-help">Sign in to give this agent permanent memory. Sign in opens syntheticmem.com.</p>`
    + problem
    + actions
    + `</div>`;
}

// ── Webview side ────────────────────────────────────────────────────────────

/** Static container; the host fills it. Sits directly above the loop bar. */
export const officeCardHtml = `<section id="officeCard" aria-label="Pixel Office connection"></section>`;

export const connectionCardsCss = `
#officeCard{margin:6px 0 8px}
#officeCard:empty{display:none}
.oc-card{border:1px solid var(--vscode-panel-border);border-left-width:3px;border-radius:4px;background:var(--vscode-editor-background);overflow:hidden}
.oc-card.oc-state-online{border-left-color:var(--vscode-testing-iconPassed,#388a34)}
.oc-card.oc-state-connecting,.oc-card.oc-state-stale{border-left-color:var(--vscode-editorWarning-foreground,#cca700)}
.oc-card.oc-state-rejected{border-left-color:var(--vscode-errorForeground,#c72e2e)}
.oc-head{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px;margin:0;border:0;border-radius:0;background:var(--vscode-sideBarSectionHeader-background,transparent);color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:12px;text-align:left;cursor:pointer}
.oc-head:hover{background:var(--vscode-list-hoverBackground)}
.oc-head:focus-visible,.oc-btn:focus-visible,.oc-link:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:1px}
.oc-head:focus-visible{outline-offset:-1px}
.oc-title{flex:1;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.oc-ver{flex-shrink:0;font-size:10px;font-weight:500;color:var(--vscode-descriptionForeground)}
.oc-status{display:inline-flex;align-items:center;gap:5px;flex-shrink:0;font-size:11px;font-weight:600;color:var(--vscode-descriptionForeground)}
.oc-dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex-shrink:0;background:currentColor}
.oc-status.oc-online{color:var(--oc-ok)}
.oc-status.oc-connecting{color:var(--oc-warn)}
.oc-status.oc-connecting .oc-dot{animation:oc-pulse 1.2s ease-in-out infinite}
.oc-status.oc-stale{color:var(--oc-warn)}
.oc-status.oc-rejected{color:var(--oc-danger)}
.oc-status.oc-offline .oc-dot,.oc-status.oc-unknown .oc-dot{background:transparent;border:1.5px solid currentColor;width:9px;height:9px}
.oc-status.oc-none{font-weight:400}
.oc-status.oc-none .oc-dot{display:none}
.oc-chev{flex-shrink:0;width:10px;font-size:10px;text-align:center;color:var(--vscode-descriptionForeground);transition:transform .15s ease-out}
#officeCard.oc-collapsed .oc-chev{transform:rotate(-90deg)}
#officeCard.oc-collapsed .oc-body{display:none}
.oc-body{padding:9px 10px 10px;border-top:1px solid var(--vscode-panel-border)}
.oc-lead{margin:0 0 6px;font-size:13px;line-height:1.35;color:var(--vscode-foreground);word-break:break-word}
.oc-lead .oc-status{margin-right:6px;vertical-align:1px}
.oc-lead strong{font-weight:600}
.oc-help{margin:0 0 9px;font-size:11px;line-height:1.5;color:var(--vscode-descriptionForeground)}
.oc-hint{margin:0 0 8px;font-size:11px;line-height:1.45;color:var(--vscode-descriptionForeground)}
.oc-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:3px 10px;margin:0 0 8px;font-size:11px;line-height:1.4}
.oc-facts dt{color:var(--vscode-descriptionForeground)}
.oc-facts dd{margin:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--vscode-foreground)}
.oc-facts code{font-family:var(--vscode-editor-font-family,monospace);font-size:11px}
.oc-muted{color:var(--vscode-descriptionForeground)}
.oc-note{margin:0 0 9px;padding:5px 8px;font-size:11px;line-height:1.45;color:var(--vscode-foreground);border-left:2px solid var(--vscode-textLink-foreground);background:var(--vscode-textBlockQuote-background,rgba(127,127,127,.1))}
.oc-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px}
.oc-btn{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:3px;border:1px solid var(--vscode-button-border,var(--vscode-panel-border));background:var(--vscode-button-secondaryBackground,transparent);color:var(--vscode-button-secondaryForeground,var(--vscode-foreground));font-family:var(--vscode-font-family);font-size:11px;line-height:16px;cursor:pointer}
.oc-btn:hover:not(:disabled){background:var(--vscode-button-secondaryHoverBackground,var(--vscode-list-hoverBackground))}
.oc-btn.oc-primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:var(--vscode-button-background)}
.oc-btn.oc-primary:hover:not(:disabled){background:var(--vscode-button-hoverBackground,var(--vscode-button-background))}
/* Status colours pulled toward the theme foreground: AA contrast for 11px text on light and dark themes. */
.oc-card,.oc-mem{--oc-danger:color-mix(in srgb,var(--vscode-errorForeground,#c72e2e) 72%,var(--vscode-foreground));--oc-ok:color-mix(in srgb,var(--vscode-testing-iconPassed,#388a34) 80%,var(--vscode-foreground));--oc-warn:color-mix(in srgb,var(--vscode-editorWarning-foreground,#cca700) 60%,var(--vscode-foreground))}
.oc-link.oc-link-danger,.oc-link.oc-link-danger:hover:not(:disabled){color:var(--oc-danger)}
.oc-btn:disabled,.oc-link:disabled{opacity:.6;cursor:progress}
.oc-link{padding:2px 0;margin:0;border:0;background:none;color:var(--vscode-textLink-foreground);font-family:var(--vscode-font-family);font-size:11px;text-decoration:underline;text-underline-offset:2px;cursor:pointer}
.oc-link:hover:not(:disabled){color:var(--vscode-textLink-activeForeground,var(--vscode-textLink-foreground))}
.oc-busy::before{content:'';width:10px;height:10px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:oc-spin .8s linear infinite;flex-shrink:0}
.oc-link.oc-busy{display:inline-flex;align-items:center;gap:5px}
.oc-pending{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:6px 8px;border-radius:3px;font-size:11px;color:var(--vscode-foreground);background:var(--vscode-textBlockQuote-background,rgba(127,127,127,.1))}
.oc-spin{width:12px;height:12px;flex-shrink:0;border:2px solid var(--vscode-progressBar-background,var(--vscode-focusBorder));border-right-color:transparent;border-radius:50%;animation:oc-spin .8s linear infinite}
.oc-error{display:flex;align-items:flex-start;gap:7px;margin:0 0 8px;font-size:11px;line-height:1.45;color:var(--oc-danger)}
.oc-error-icon{flex-shrink:0;width:14px;height:14px;border-radius:50%;background:var(--oc-danger);color:var(--vscode-editor-background,#fff);font-size:10px;font-weight:700;line-height:14px;text-align:center}
.oc-mem{margin:0 0 10px}
.oc-mem-none,.oc-mem-off{padding-bottom:10px;border-bottom:1px solid var(--vscode-panel-border)}
.mcp-acc-head:has(#mcpSynthmem_badge:not(:empty)) .mcp-acc-sub{display:none}
/* The form's inline style attributes are blocked by the webview CSP; space its buttons with classes. */
#mcpSynthmem_form .mcp-card-actions{justify-content:flex-start;flex-wrap:wrap;gap:6px}
#mcpSynthmem_form .mcp-install-btn{padding:4px 10px;font-size:11px}
#mcpSynthmem_form .mcp-remove-btn{margin-left:auto}
#mcpSynthmem_form .sm-key-hint{opacity:.7}
#mcpSynthmem_form .sm-anchor{color:var(--vscode-textLink-foreground)}
#mcpSynthmem_form .sm-saved{margin:-2px 0 6px;font-size:11px;color:var(--vscode-descriptionForeground)}
#mcpSynthmem_status{font-size:11px;margin-top:6px;min-height:14px;color:var(--vscode-descriptionForeground)}
.sm-hidden{display:none}
.cfg-saved-hint{margin:-4px 0 8px;font-size:11px;line-height:1.45;color:var(--vscode-descriptionForeground)}
.cfg-field-error{margin:-4px 0 8px;font-size:11px;line-height:1.45;color:var(--oc-danger,var(--vscode-errorForeground))}
#panelSettings{--oc-danger:color-mix(in srgb,var(--vscode-errorForeground,#c72e2e) 72%,var(--vscode-foreground))}
#mcpSynthmem_badge:empty{display:none}
@keyframes oc-spin{to{transform:rotate(360deg)}}
@keyframes oc-pulse{0%,100%{opacity:1}50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){.oc-spin,.oc-busy::before,.oc-status.oc-connecting .oc-dot{animation:none}.oc-chev{transition:none}}
`;

/**
 * Webview script: swap in the host's HTML, keep the collapsed state, forward
 * clicks. Uses `vscode` (acquireVsCodeApi) from sidebar.ts.
 */
export const connectionCardsScript = `
var _ocCollapsed = !!((vscode.getState && vscode.getState()) || {}).ocCollapsed;
var _smFormOpen = false;
var _memoryConnected = false;
function _applyOfficeCollapse(){
  var oc = document.getElementById('officeCard');
  if(!oc) return;
  oc.classList.toggle('oc-collapsed', _ocCollapsed);
  var head = oc.querySelector('[data-oc-toggle]');
  if(head){ head.setAttribute('aria-expanded', _ocCollapsed ? 'false' : 'true'); }
}
function _applyMemoryForm(){
  var form = document.getElementById('mcpSynthmem_form');
  if(form){ form.classList.toggle('sm-hidden', _memoryConnected && !_smFormOpen); }
}
// Keyboard users keep their place: refocus the same control after a re-render.
function _focusKey(root){
  var a = document.activeElement;
  if(!a || !root || !root.contains(a)) return null;
  if(a.hasAttribute('data-oc-toggle')) return '[data-oc-toggle]';
  var act = a.getAttribute('data-oc-action');
  return act ? '[data-oc-action="' + act + '"]' : null;
}
function _swap(el, html){
  if(!el) return;
  var key = _focusKey(el);
  el.innerHTML = html || '';
  if(key){ var again = el.querySelector(key) || el.querySelector('button'); if(again){ again.focus(); } }
}
function renderConnections(msg){
  _swap(document.getElementById('officeCard'), msg.officeHtml);
  _applyOfficeCollapse();
  _swap(document.getElementById('mcpSynthmem_conn'), msg.memoryHtml);
  var badge = document.getElementById('mcpSynthmem_badge');
  if(badge){ badge.innerHTML = msg.memoryBadgeHtml || ''; }
  if(!msg.memoryConnected){ _smFormOpen = false; }
  _memoryConnected = !!msg.memoryConnected;
  _applyMemoryForm();
  // Nothing saved here: no Remove button.
  var rm = document.getElementById('removeMcpSynthmemBtn');
  if(rm){ rm.classList.toggle('sm-hidden', !msg.memoryHasEntry); }
}
document.addEventListener('click', function(e){
  var el = e.target && e.target.closest ? e.target.closest('[data-oc-action],[data-oc-toggle]') : null;
  if(!el) return;
  if(el.hasAttribute('data-oc-toggle')){
    _ocCollapsed = !_ocCollapsed;
    var st = (vscode.getState && vscode.getState()) || {};
    st.ocCollapsed = _ocCollapsed;
    if(vscode.setState){ vscode.setState(st); }
    _applyOfficeCollapse();
    return;
  }
  var action = el.getAttribute('data-oc-action');
  if(action === 'toggleMemoryKeyForm'){
    _smFormOpen = !_smFormOpen;
    _applyMemoryForm();
    if(_smFormOpen){ var key = document.getElementById('mcpSynthmem_key'); if(key){ key.focus(); key.select(); } }
    return;
  }
  if(action === 'turnOnMemory'){
    var cb = document.getElementById('mcpSynthmem_enabled');
    if(cb && !cb.checked){ cb.checked = true; cb.dispatchEvent(new Event('change')); }
    return;
  }
  if(el.disabled) return;
  // Feedback right at the button until the host re-renders (spinner, then the result).
  if(/^(signIn|retrySignIn|switchOffice|pasteOfficeInvite|disconnect)/.test(action)){
    el.disabled = true;
    el.classList.add('oc-busy');
  }
  vscode.postMessage({command: action, mode: el.getAttribute('data-mode') || undefined, target: el.getAttribute('data-target') || undefined});
});

// Masked secrets (secretMasking.ts). A field that shows the mask selects all
// on focus, so typing or pasting replaces it; text added next to the mask
// drops the mask. The extension still refuses any mixed value it is sent.
var _MASK = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022';
function _maskedInput(el){
  return !!el && el.tagName === 'INPUT' && typeof el.value === 'string' && el.value.indexOf(_MASK) !== -1;
}
document.addEventListener('focusin', function(e){
  var el = e.target;
  if(_maskedInput(el)){ setTimeout(function(){ try { el.select(); } catch(_e){} }, 0); }
});
document.addEventListener('mouseup', function(e){
  var el = e.target;
  if(_maskedInput(el) && el.value === _MASK && el.selectionStart === el.selectionEnd){ try { el.select(); } catch(_e){} }
});
document.addEventListener('input', function(e){
  var el = e.target;
  if(!el || typeof el.value !== 'string' || el.value.indexOf(_MASK) === -1) return;
  if(el.tagName === 'INPUT'){
    if(el.value !== _MASK){ el.value = el.value.split(_MASK).join(''); }
    return;
  }
  if(el.tagName === 'TEXTAREA'){
    // KEY=VALUE lines: only a value that is the mask plus more text changes.
    var changed = false;
    var lines = el.value.split('\\n').map(function(line){
      var eq = line.indexOf('=');
      if(eq < 0) return line;
      var v = line.slice(eq + 1);
      if(v !== _MASK && v.indexOf(_MASK) !== -1){ changed = true; return line.slice(0, eq + 1) + v.split(_MASK).join(''); }
      return line;
    });
    if(changed){ el.value = lines.join('\\n'); }
  }
}, true);

// A settings field the extension refused (nothing was saved): show why, at the field.
window.renderSettingsFieldError = function(msg){
  if(typeof showTab === 'function'){ showTab('settings'); }
  var box = document.getElementById('cfg_' + msg.field + '_error');
  if(box){ box.textContent = msg.error || 'Not saved.'; box.classList.remove('sm-hidden'); }
  var input = document.getElementById('cfg_' + msg.field);
  if(input){ input.focus(); try { input.select(); } catch(_e){} }
};
document.addEventListener('input', function(e){
  var el = e.target;
  if(el && el.id){ var box = document.getElementById(el.id + '_error'); if(box){ box.classList.add('sm-hidden'); box.textContent = ''; } }
});

vscode.postMessage({command: 'connectionsReady'});
`;
