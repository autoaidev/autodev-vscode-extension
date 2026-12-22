import * as fs from 'fs';
import * as path from 'path';
import { applyWsUrl } from 'autodev-cli/connect';
import { ConfigManager } from 'autodev-cli/configManager';
import { remoteCatalogEntry, remoteServerSpec } from 'autodev-cli/core/mcpCatalog';
import { loadProjectUserMcp, removeProjectUserMcp, saveProjectUserMcp } from 'autodev-cli/core/projectMcp';
import { ensureGitExclude, gitExcludeFile, gitIgnoreModeOf } from 'autodev-cli/core/projectGitignore';
import { ensureAttachedIgnore, isAttachedRoot } from 'autodev-cli/core/attachedFolder';
import { loadSettingsForRoot, settingsReadPath, settingsWritePath } from 'autodev-cli/core/settingsLoader';
import { readJsonConfig } from 'autodev-cli/core/jsoncFile';
import { applyAllSkills, applyMcpSkills } from 'autodev-cli/protocolSections';
import { clearOfficeMcpOptOut } from './settingsIntent';
import {
  CREDENTIAL_IGNORE_ENTRIES,
  chmodCredentialFiles,
  ensureCredentialGitignore,
  memorySecretKey,
  OFFICE_SLUG_STATE_KEY,
  officeConnectUrl,
  officeSecretKey,
  OFFICE_WEB_HINT_STATE_KEY,
  OAuthProtocolError,
  parseStoredMemoryToken,
  parseStoredOfficeToken,
  redactOAuthText,
  resolveMemoryMcpUrl,
  revokeAccessToken,
  safeDisplayLabel,
  serializeMemorySecret,
  serializeOfficeSecret,
  shouldRevokeSyntheticMem,
} from './oauthClient';
import type { MemoryToken, OfficeToken } from './oauthClient';

/**
 * Minimal slice of vscode.ExtensionContext these helpers need.
 * SecretStorage is process-wide; workspaceState is per workspace. Callers
 * pass the real context. Tests pass a fake with the same shape.
 */
export interface OAuthSecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

export interface OAuthWorkspaceState {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<unknown>;
}

export interface OAuthWorkspaceContext {
  secrets: OAuthSecretStore;
  workspaceState: OAuthWorkspaceState;
}

/**
 * Git-ignore and mode 0600 every file that holds a token copy.
 * SecretStorage is the source of truth; these files exist only because the
 * CLI loop and MCP clients read them. The ignore list is the CLI's
 * PROJECT_GITIGNORE_ENTRIES (includes `.grok/`). Office keys are not revoked.
 */
export function protectCredentialCopies(root: string): void {
  try {
    const settings = loadSettingsForRoot(root) as { gitIgnoreMode?: unknown };
    const mode = gitIgnoreModeOf(settings.gitIgnoreMode);
    if (isAttachedRoot(root)) {
      // Attached folders keep secrets under .autodev/ and do not edit .gitignore.
      // MCP sync does not write .grok/ or .mcp.json there.
      ensureAttachedIgnore(root, mode);
    } else if (mode === 'exclude' && gitExcludeFile(root)) {
      ensureGitExclude(root, [...CREDENTIAL_IGNORE_ENTRIES]);
    } else {
      // 'gitignore', 'off', or a folder that is not a git repo. 'off' would
      // otherwise leave the token in a file git can commit. The owner decision
      // requires these paths to be git-ignored.
      ensureCredentialGitignore(root);
    }
  } catch {
    try { ensureCredentialGitignore(root); } catch { /* ignore file unwritable */ }
  }
  chmodCredentialFiles(root);
}

function bearerFromEntry(entry: unknown): string {
  if (!entry || typeof entry !== 'object') { return ''; }
  const headers = (entry as { headers?: unknown }).headers;
  if (!headers || typeof headers !== 'object') { return ''; }
  const record = headers as Record<string, unknown>;
  const raw = record.Authorization ?? record.authorization;
  if (typeof raw !== 'string') { return ''; }
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match ? match[1] : '';
}

function urlFromEntry(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object') { return undefined; }
  const url = (entry as { url?: unknown }).url;
  return typeof url === 'string' && url.length > 0 ? url : undefined;
}

function writeMemoryEntry(root: string, accessToken: string, mcpUrl: string): void {
  const entry = remoteCatalogEntry('syntheticmem');
  if (!entry) { throw new OAuthProtocolError('SyntheticMem is not available in this AutoDev build.'); }
  const server = remoteServerSpec(entry, accessToken);
  server.url = mcpUrl;
  server._meta = { ...(server._meta || {}), catalogId: entry.id };
  const user = loadProjectUserMcp(root);
  user[entry.id] = server;
  saveProjectUserMcp(root, user);
  try { applyAllSkills(root); applyMcpSkills(root, loadSettingsForRoot(root)); } catch { /* same as the paste-key path */ }
}

function workspaceSlug(context: OAuthWorkspaceContext): string | undefined {
  const raw = context.workspaceState.get<unknown>(OFFICE_SLUG_STATE_KEY);
  return typeof raw === 'string' && raw.trim() ? raw : undefined;
}

/** Write the office token into SecretStorage, then the git-ignored 0600 file the CLI loop reads. */
export async function applyOfficeConnection(
  context: OAuthWorkspaceContext,
  root: string,
  token: OfficeToken,
  issuer: string,
): Promise<{ slug: string; label: string }> {
  const connectUrl = officeConnectUrl(token);
  // Secret first, keyed by this root. The file written below is a copy the
  // CLI loop has to read. This key is the agent's own key — never send it
  // to /oauth/revoke. Do not write the legacy global `autodev.office.<slug>`
  // key: every workspace would share it.
  await context.secrets.store(
    officeSecretKey(root),
    serializeOfficeSecret(token, issuer, connectUrl),
  );
  await context.workspaceState.update(OFFICE_SLUG_STATE_KEY, token.office.slug);
  // The OAuth record names its own web app; a hint from an older pasted setup URL no longer applies.
  await context.workspaceState.update(OFFICE_WEB_HINT_STATE_KEY, undefined);
  applyWsUrl(root, connectUrl, { reenableOfficeMcp: true });
  if (clearOfficeMcpOptOut(root)) {
    ConfigManager.syncProjectMcpServers(root);
  }
  protectCredentialCopies(root);
  return {
    slug: token.office.slug,
    label: token.office.name || token.office.slug,
  };
}

/** Write the memory token into SecretStorage, then the git-ignored 0600 MCP entry. */
export async function applyMemoryConnection(
  context: OAuthWorkspaceContext,
  root: string,
  token: MemoryToken,
  issuer: string,
): Promise<{ label: string }> {
  const mcpUrl = resolveMemoryMcpUrl(token, issuer);
  await context.secrets.store(memorySecretKey(root), serializeMemorySecret(token, issuer));
  writeMemoryEntry(root, token.access_token, mcpUrl);
  ConfigManager.syncProjectMcpServers(root);
  protectCredentialCopies(root);
  const label = safeDisplayLabel(token.agent.name || token.agent.id || 'SyntheticMem') || 'SyntheticMem';
  return { label };
}

/**
 * Project this workspace's office secret onto the settings file the task loop
 * reads. No-op for any other root, and when this workspace has no OAuth
 * office token. Does not revoke.
 */
export async function injectOfficeTokenFromSecret(context: OAuthWorkspaceContext, root: string): Promise<void> {
  if (!root) { return; }
  const slug = workspaceSlug(context);
  if (!slug) { return; }
  let raw: string | undefined;
  try { raw = await context.secrets.get(officeSecretKey(root)); } catch { return; }
  const stored = parseStoredOfficeToken(raw);
  if (!stored || stored.slug !== slug) { return; }
  const settings = loadSettingsForRoot(root);
  const same = settings.serverApiKey === stored.accessToken && settings.wsUrl === stored.connectUrl;
  if (!same) {
    applyWsUrl(root, stored.connectUrl, { reenableOfficeMcp: true });
    if (clearOfficeMcpOptOut(root)) { ConfigManager.syncProjectMcpServers(root); }
  }
  protectCredentialCopies(root);
}

/**
 * Project this workspace's SyntheticMem secret onto its MCP entry before a sync.
 * A root that never ran Connect has no secret, so nothing is written there.
 * Returns true when the file copy was rewritten.
 */
export async function injectMemoryTokenFromSecret(context: OAuthWorkspaceContext, root: string): Promise<boolean> {
  if (!root) { return false; }
  let raw: string | undefined;
  try { raw = await context.secrets.get(memorySecretKey(root)); } catch { return false; }
  const stored = parseStoredMemoryToken(raw);
  if (!stored) { return false; }
  const entry = remoteCatalogEntry('syntheticmem');
  if (!entry) { return false; }
  const current = loadProjectUserMcp(root)[entry.id];
  const same = bearerFromEntry(current) === stored.accessToken && urlFromEntry(current) === stored.mcpUrl;
  if (!same) { writeMemoryEntry(root, stored.accessToken, stored.mcpUrl); }
  protectCredentialCopies(root);
  return !same;
}

/** Read both secrets for this root and refresh the file copies the CLI and MCP clients read. */
export async function injectStoredTokens(context: OAuthWorkspaceContext, root: string): Promise<void> {
  await injectOfficeTokenFromSecret(context, root);
  const memoryChanged = await injectMemoryTokenFromSecret(context, root);
  if (memoryChanged) {
    try { ConfigManager.syncProjectMcpServers(root); } catch { /* the sync caller reports this */ }
    protectCredentialCopies(root);
  }
}

/** Drop this workspace's OAuth office secret without revoking it. A pasted invite replaces that copy. */
export async function clearCurrentOfficeSecret(context: OAuthWorkspaceContext, root: string): Promise<void> {
  if (root) {
    try { await context.secrets.delete(officeSecretKey(root)); } catch { /* already gone */ }
  }
  await context.workspaceState.update(OFFICE_SLUG_STATE_KEY, undefined);
}

/** Drop this workspace's OAuth SyntheticMem secret. Does not revoke and does not edit MCP config. */
export async function clearMemoryOAuthSecret(context: OAuthWorkspaceContext, root: string): Promise<void> {
  if (!root) { return; }
  try { await context.secrets.delete(memorySecretKey(root)); } catch { /* already gone */ }
}

/**
 * Remove SyntheticMem from this workspace.
 * POST {issuer}/oauth/revoke only when this workspace's own OAuth record
 * exists and its token equals the bearer in this workspace's MCP entry.
 * A pasted key, a demo key, or another workspace's token is removed locally
 * and left alive on the server. Office agent keys are never revoked.
 */
export async function disconnectSyntheticMem(
  context: OAuthWorkspaceContext,
  root: string,
): Promise<{ revoked: boolean; warning?: string }> {
  let raw: string | undefined;
  try { raw = await context.secrets.get(memorySecretKey(root)); } catch { raw = undefined; }
  const stored = parseStoredMemoryToken(raw);
  const entry = remoteCatalogEntry('syntheticmem');
  const current = entry ? loadProjectUserMcp(root)[entry.id] : undefined;
  const mcpBearer = bearerFromEntry(current);
  let warning: string | undefined;
  let revoked = false;
  if (stored && shouldRevokeSyntheticMem(stored.accessToken, mcpBearer)) {
    try {
      await revokeAccessToken({ issuer: stored.issuer, token: stored.accessToken });
      revoked = true;
    } catch (err) {
      warning = err instanceof Error ? redactOAuthText(err.message) : 'Could not revoke the SyntheticMem key.';
    }
  }
  await clearMemoryOAuthSecret(context, root);
  if (entry) { removeProjectUserMcp(root, entry.id); }
  protectCredentialCopies(root);
  return { revoked, warning };
}

/**
 * Settings keys that bind a folder to an office: the ones `autodev connect`
 * writes, the documented aliases the CLI loader folds into them
 * (`officeWsUrl` / `apiKey` / `slug`), and the office's agent id.
 */
export const OFFICE_BINDING_KEYS: readonly string[] = [
  'wsUrl', 'serverBaseUrl', 'serverApiKey', 'webhookSlug',
  'officeWsUrl', 'apiKey', 'slug',
  'agentId',
];

function relSettings(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/') || file;
}

/**
 * Check that the office binding can be removed from this folder's settings,
 * without writing anything. Returns the new settings object (binding keys
 * removed), or undefined when there is no settings file or no binding key in
 * it. Throws, with the keys to remove by hand, when the file does not parse or
 * is JSONC (AutoDev does not rewrite a file with comments).
 */
export function planOfficeUnbind(root: string): { file: string; next: Record<string, unknown> } | undefined {
  if (!root) { return undefined; }
  const readPath = settingsReadPath(root);
  const writePath = settingsWritePath(root);
  const read = readJsonConfig(readPath);
  const keys = OFFICE_BINDING_KEYS.join(', ');
  if (!read.ok) {
    throw new Error(`${relSettings(root, readPath)} is not valid JSON (${read.error}). Fix it, or remove these keys by hand: ${keys}.`);
  }
  if (!read.exists) { return undefined; }
  const present = OFFICE_BINDING_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(read.value, key));
  if (present.length === 0) { return undefined; }
  // A legacy .vscode/autodev.json is only read; the result goes to the canonical
  // file (the same migration every CLI settings write does).
  if (readPath === writePath && !read.plainJson) {
    throw new Error(`${relSettings(root, readPath)} has comments, which AutoDev does not rewrite. Remove these keys by hand: ${present.join(', ')}.`);
  }
  const next: Record<string, unknown> = { ...read.value };
  for (const key of present) { delete next[key]; }
  return { file: writePath, next };
}

/** Replace `file` in one step: write a 0600 sibling, then rename it over the file. */
function writeFileAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
    throw err;
  }
  try { fs.chmodSync(file, 0o600); } catch { /* non-POSIX */ }
}

/**
 * Remove the office binding from this folder's `.autodev/settings.json`.
 * Every other key stays. The file is replaced atomically, or not at all
 * (see planOfficeUnbind for when it refuses). Returns true when it changed.
 */
export function unbindOfficeSettings(root: string): boolean {
  const plan = planOfficeUnbind(root);
  if (!plan) { return false; }
  writeFileAtomic(plan.file, JSON.stringify(plan.next, null, 2) + '\n');
  return true;
}

/**
 * Disconnect this folder from its office, all or nothing:
 *  1. Check settings.json can be rewritten (throws before anything changes).
 *  2. Replace it atomically without the binding keys.
 *  3. Only then drop the OAuth slug (which alone stops injectOfficeTokenFromSecret)
 *     and this workspace's OAuth secret, and the pasted setup-URL web hint.
 *  4. Re-sync the project MCP config: an unbound folder gets no
 *     `pixel-office` entry, and the sync prunes the one it wrote.
 * The agent's key is never revoked: it is the agent's own key in the office,
 * and the character stays there. The caller stops a running loop first.
 */
export async function disconnectOffice(
  context: OAuthWorkspaceContext,
  root: string,
): Promise<{ settingsChanged: boolean; warning?: string }> {
  const plan = planOfficeUnbind(root);
  if (plan) { writeFileAtomic(plan.file, JSON.stringify(plan.next, null, 2) + '\n'); }
  await context.workspaceState.update(OFFICE_SLUG_STATE_KEY, undefined);
  await context.workspaceState.update(OFFICE_WEB_HINT_STATE_KEY, undefined);
  await clearCurrentOfficeSecret(context, root);
  let warning: string | undefined;
  try {
    ConfigManager.syncProjectMcpServers(root);
  } catch (err) {
    warning = err instanceof Error ? redactOAuthText(err.message) : 'MCP config sync failed.';
  }
  protectCredentialCopies(root);
  return { settingsChanged: !!plan, ...(warning ? { warning } : {}) };
}
