// ---------------------------------------------------------------------------
// Sign-in progress, for the sidebar cards.
//
// The browser sign-in (oauthConnect.ts) and the paste-a-link connect
// (connectCommand.ts) report what they are doing here, so the Pixel Office and
// SyntheticMem cards can show a spinner at the button the user pressed, then
// "connected", "cancelled" or an error with a retry.
//
// No vscode import: the sidebar and the tests both subscribe.
// ---------------------------------------------------------------------------

/** Which card a flow belongs to. */
export type SignInTarget = 'office' | 'memory';

/** How the flow was started (the card's retry button repeats it). */
export type SignInMode = 'office' | 'office-custom' | 'paste' | 'memory';

/**
 * - pending:   the browser (or the connect request) is still running.
 * - connected: it finished and the workspace is bound.
 * - cancelled: the user cancelled, in the editor or in the browser.
 * - failed:    it timed out or the server refused. `message` says why.
 * - idle:      the user backed out before anything started (closed an input box).
 */
export type SignInPhase = 'pending' | 'connected' | 'cancelled' | 'failed' | 'idle';

export interface SignInEvent {
  target: SignInTarget;
  mode: SignInMode;
  phase: SignInPhase;
  /** One line for the card. Already redacted; never carries a URL query or token. */
  message?: string;
  /** Date.now() when the event was emitted. */
  at: number;
}

type Listener = (event: SignInEvent) => void;

const listeners = new Set<Listener>();
const latest = new Map<SignInTarget, SignInEvent>();

export function targetOfMode(mode: SignInMode): SignInTarget {
  return mode === 'memory' ? 'memory' : 'office';
}

/** Report a step of a sign-in flow. A listener that throws does not stop the others. */
export function emitSignIn(mode: SignInMode, phase: SignInPhase, message?: string): SignInEvent {
  const event: SignInEvent = { target: targetOfMode(mode), mode, phase, at: Date.now() };
  if (message) { event.message = message; }
  latest.set(event.target, event);
  for (const listener of [...listeners]) {
    try { listener(event); } catch { /* a broken listener must not break sign-in */ }
  }
  return event;
}

/** Subscribe. Returns a disposable (VS Code's `{ dispose() }` shape). */
export function onSignIn(listener: Listener): { dispose(): void } {
  listeners.add(listener);
  return { dispose: () => { listeners.delete(listener); } };
}

/** Last event for a card, so a re-rendered sidebar keeps showing the spinner. */
export function latestSignIn(target: SignInTarget): SignInEvent | undefined {
  return latest.get(target);
}

/** Forget the last event for a card (after the card showed its result once). */
export function clearSignIn(target: SignInTarget): void {
  latest.delete(target);
}

/** Tests only. */
export function resetSignInEventsForTests(): void {
  listeners.clear();
  latest.clear();
}
