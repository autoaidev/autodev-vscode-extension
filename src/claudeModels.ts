/**
 * Claude Code model menu (claude-cli and claude-tui).
 *
 * Ids are the exact strings Claude Code accepts, with no date suffix.
 * The four current models are 1M context. The four after them are still
 * served: Opus 5, Opus 4.8 and Sonnet 5 are 1M, Haiku 4.5 is 200K. Each
 * label names its context window. An empty id leaves the choice to Claude Code.
 *
 * GitHub Copilot uses a different spelling (dots, for example claude-opus-4.7).
 * That menu is not this list.
 */

export interface ClaudeModelOption {
  /** Value stored in settings.claudeModel. Empty means no override. */
  id: string;
  label: string;
}

export const CLAUDE_MODEL_OPTIONS: readonly ClaudeModelOption[] = [
  { id: '', label: 'Default' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2 (1M)' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5 (1M)' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5 (1M)' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5 (1M)' },
  { id: 'claude-opus-5', label: 'Opus 5 (1M)' },
  { id: 'claude-opus-4-8', label: 'Opus 4.8 (1M)' },
  { id: 'claude-sonnet-5', label: 'Sonnet 5 (1M)' },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5 (200K)' },
];

const KNOWN_CLAUDE_MODEL_IDS = new Set(CLAUDE_MODEL_OPTIONS.map((option) => option.id));

/**
 * Menu rows for the sidebar. A saved id that is not in the current family
 * (an old alias such as "opus", or a retired id) stays as its own row so a
 * settings file is not rewritten to a different model.
 */
export function claudeModelOptions(saved: unknown): ClaudeModelOption[] {
  const options = CLAUDE_MODEL_OPTIONS.map((option) => ({ id: option.id, label: option.label }));
  if (typeof saved !== 'string' || saved === '' || KNOWN_CLAUDE_MODEL_IDS.has(saved)) {
    return options;
  }
  options.push({ id: saved, label: `${saved} (saved)` });
  return options;
}
