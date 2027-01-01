import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import { detectBinPath } from './binDetect';
import { isSafeNpmPackageName, projectProbeTargets, safeProjectProbeTarget } from './mcpInstallGuard';
import { areHooksInstalled, installHooks, uninstallHooks } from 'autodev-cli/hooksManager';
import { isOpenCodeHooksInstalled, installOpenCodeHooks, uninstallOpenCodeHooks } from 'autodev-cli/openCodeHooksManager';
import { ConfigManager } from 'autodev-cli/configManager';
import { loadProjectUserMcp } from 'autodev-cli/core/projectMcp';
import { mcpSavedNotice, removeUserMcp, saveUserMcp, syncWorkspaceMcp } from './mcpProjectSync';
import { buildDetect } from 'autodev-cli/commands/mcp';
import { serverSpecFor, catalogEntry, uvInstallHint, pythonInstallHint, remoteCatalogEntry, remoteServerSpec, type CreativeAppId } from 'autodev-cli/core/mcpCatalog';
import { fetchRemoteDemoKey } from 'autodev-cli/commands/mcp';
import { DEFAULT_MCP_SERVERS } from 'autodev-cli/mcpManager';
import { getMcpInstallSnapshot, checkMcpInstallAsync, refreshMcpInstall, installCommandFor, invalidateMcpInstallCache } from 'autodev-cli/mcpInstallCheck';
import { testEmailViaMcp } from 'autodev-cli/mcpEmailTest';
import { ProviderId, ProviderConfig, PROVIDERS } from 'autodev-cli/providers';
import { LoopState } from 'autodev-cli/taskLoop';
import { taskLoopRunner } from 'autodev-cli/taskLoop';
import { loadSettings, saveSettings, AutodevSettings, getBuiltinProfiles } from './settings';
import { claudeModelOptions } from './claudeModels';
import { cancelOAuthSignIn, clearMemoryOAuthSecret, disconnectOffice, disconnectSyntheticMem, injectMemoryTokenFromSecret, protectCredentialCopies } from './oauthConnect';
import {
  classifyLoopLog,
  mergeWsSignal,
  collectMemorySources,
  collectOfficeSources,
  demoMarkerFor,
  MEMORY_DEMO_STATE_KEY,
  resolveMemoryConnection,
  resolveOfficeConnection,
  mcpCharacterName,
  mcpOnlyStatusLine,
  type MemoryConnection,
  type OfficeConnection,
  type WsSignal,
} from './connectionState';
import { CONNECTION_COMMANDS, handleConnectionMessage, switchOfficeChoices, type ConnectionDeps } from './connectionMessages';
import { connectionCardsCss, connectionCardsScript, officeCardHtml, renderMemoryBadge, renderMemoryPanel, renderOfficeCard } from './sidebarConnectionCards';
import { forgetMcpDoctor, mcpCardFlags, onMcpDoctorResult, runMcpDoctor, type DoctorSummary } from './mcpDoctor';
import { clearSignIn, latestSignIn, onSignIn, type SignInEvent } from './signInEvents';
import {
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
} from './secretMasking';
import { memorySecretKey, OFFICE_WEB_HINT_STATE_KEY, parseStoredMemoryToken, redactOAuthText } from './oauthClient';
import { clearCurrentOfficeSecret, planOfficeUnbind } from './oauthWorkspace';
import { clearOfficeMcpOptOut } from './settingsIntent';
import { applyWsUrl } from 'autodev-cli/connect';
import { keepExplicitMarker, noteResumeSessionChoice } from './settingsIntent';
import { applyMcpSkills, applyAllSkills } from 'autodev-cli/protocolSections';
import { Task, parseTodo, pruneTodoToArchive } from 'autodev-cli/todo';
import { todoWriter } from 'autodev-cli/todoWriteManager';
import { getSessionId, clearSessionId, saveSessionId as _saveSessionId, saveSessionName, getSessionName } from 'autodev-cli/sessionState';
import { mcpConfigCss, mcpConfigHtml, mcpConfigScript } from './sidebarMcpConfig';
import { sidebarCss } from './sidebarCss';
import { tasksPanelHtml, tasksPanelScript } from './sidebarTasksPanel';
import { profilePanelHtml, profilePanelScript } from './sidebarProfilePanel';
import { settingsPanelHtml, settingsPanelScript } from './sidebarSettingsPanel';
import { PROFILE_SECTIONS } from 'autodev-cli/profileBuilder';
import { PERIODIC_ACTIONS } from 'autodev-cli/periodicActions';
import { rebuildProfile, AGENT_PROFILE_FILE } from 'autodev-cli/messageBuilder';
import { copilotNpmRoot, clearCopilotSdkCache } from 'autodev-cli/providers/copilotSdkProvider';
import { listClaudeSessions } from 'autodev-cli/providers/claudeCliProvider';
import { listOpenCodeSessions } from 'autodev-cli/providers/opencodeCliProvider';

// ---------------------------------------------------------------------------
// TodoViewProvider — sidebar webview that shows TODO.md tasks + loop controls
// ---------------------------------------------------------------------------

const PROVIDER_KEY = 'autodev.selectedProvider';
const FALLBACK_PROVIDER_KEY = 'autodev.fallbackProvider';
const FALLBACK_ENABLED_KEY  = 'autodev.fallbackProviderEnabled';

// Step-0 provider metadata: the binary to probe on PATH, the one-line install
// command, the sign-in command, and a docs URL. Drives the "CLI not found"
// onboarding banner + the gated Start button. Best-effort package names.
interface ProviderMeta { bin: string; install: string; auth: string; docs: string }
const PROVIDER_META: Record<string, ProviderMeta> = {
  'claude-cli':   { bin: 'claude',   install: 'npm install -g @anthropic-ai/claude-code', auth: 'claude',              docs: 'https://docs.anthropic.com/en/docs/claude-code/overview' },
  'claude-tui':   { bin: 'claude',   install: 'npm install -g @anthropic-ai/claude-code', auth: 'claude',              docs: 'https://docs.anthropic.com/en/docs/claude-code/overview' },
  'copilot-cli':  { bin: 'copilot',  install: 'npm install -g @github/copilot',           auth: 'copilot',             docs: 'https://docs.github.com/copilot' },
  'copilot-sdk':  { bin: 'copilot',  install: 'npm install -g @github/copilot',           auth: 'copilot',             docs: 'https://docs.github.com/copilot' },
  'opencode-cli': { bin: 'opencode', install: 'npm install -g opencode-ai',               auth: 'opencode auth login', docs: 'https://opencode.ai/docs' },
  'opencode-sdk': { bin: 'opencode', install: 'npm install -g opencode-ai',               auth: 'opencode auth login', docs: 'https://opencode.ai/docs' },
  'grok-cli':     { bin: 'grok',     install: 'npm install -g @vibe-kit/grok-cli',        auth: 'grok',                docs: 'https://github.com/superagent-ai/grok-cli' },
  'grok-tui':     { bin: 'grok',     install: 'npm install -g @vibe-kit/grok-cli',        auth: 'grok',                docs: 'https://github.com/superagent-ai/grok-cli' },
  'grok-acp':     { bin: 'grok',     install: 'npm install -g @vibe-kit/grok-cli',        auth: 'grok',                docs: 'https://github.com/superagent-ai/grok-cli' },
};

export class TodoViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'autodev.chatStatus';

  private _view?: vscode.WebviewView;
  private _tasks: Task[] = [];
  private _loopState: LoopState = 'idle';
  private _loopTask?: string;
  private _claudeActivity?: string;
  private _selectedProvider: ProviderId;
  private _fallbackProvider: ProviderId;
  private _fallbackProviderEnabled: boolean;
  private _watcher?: vscode.FileSystemWatcher;
  private _sessionWatcher?: vscode.FileSystemWatcher;
  private _settingsWatcher?: vscode.FileSystemWatcher;
  private _pollTimer?: ReturnType<typeof setInterval>;
  private _lastNotifyTime = 0;
  private _lastKnownMtime = 0;
  private _cozempicInstalled: boolean | null = null;
  private _binInstalled: Record<string, boolean> = {}; // provider CLI bin -> on PATH (Step-0 probe)
  private _binPath: Record<string, string> = {};       // provider CLI bin -> resolved absolute path (when found on disk)
  private _ocSessionsCache: Array<{ id: string; mtime: number }> = [];
  // Connection cards (Pixel Office above the loop bar, SyntheticMem in Tools).
  private _office?: OfficeConnection;
  private _memory?: MemoryConnection;
  private _ws?: WsSignal;                  // this window's loop WebSocket, from its log lines
  private _loopBinding?: { host: string; slug: string }; // what this window's loop read at Start
  private _lastConnections = '';           // last `connections` payload posted (skip unchanged)
  private _officeBinding = '';             // host|agent|key hint last rendered (detects a binding change)
  private _memoryBinding = '';
  private _presenceTimer?: ReturnType<typeof setTimeout>;
  private _logLine: (msg: string) => void = () => { /* set by extension.ts */ };
  private _connChain: Promise<void> = Promise.resolve();
  private _connQueued = false;
  private _connForce = false;
  private _presenceWatcher?: vscode.FileSystemWatcher;
  private _mcpWatcher?: vscode.FileSystemWatcher;
  /** Set for the Save All that is in flight, so the next push can confirm it. */
  private _announceMcpSave = false;
  /** Shown on the Tools tab until the next save replaces it. */
  private _mcpSaveNotice: string | null = null;
  /** Shown on the Tools tab until a later sync succeeds. Survives the re-render that follows a push. */
  private _mcpSaveError: string | null = null;
  private _mcpOfficeBroken = false;
  private _mcpMemoryBroken = false;
  /** checkedAt of the newest doctor result applied to the cards. */
  private _mcpResultAt = 0;
  private readonly _extensionVersion: string;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _context: vscode.ExtensionContext
  ) {
    this._selectedProvider =
      this._context.workspaceState.get<ProviderId>(PROVIDER_KEY) ?? 'claude-cli';
    this._fallbackProvider =
      this._context.workspaceState.get<ProviderId>(FALLBACK_PROVIDER_KEY) ?? 'opencode-cli';
    this._fallbackProviderEnabled =
      this._context.workspaceState.get<boolean>(FALLBACK_ENABLED_KEY) ?? false;
    const version = this._context.extension?.packageJSON?.version;
    this._extensionVersion = typeof version === 'string' ? version : '';
    this._context.subscriptions.push(
      onSignIn((event) => this._onSignInEvent(event)),
      { dispose: onMcpDoctorResult((dir, summary) => this._applyMcpDoctor(dir, summary)) },
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        // A different first folder is a different office binding.
        this._ws = undefined;
        this._mcpOfficeBroken = false;
        this._mcpMemoryBroken = false;
        this._mcpResultAt = 0;
        if (this._view) { this._startWatcher(); }
        this._refreshTasks();
        void this.refreshConnections(true);
      }),
    );
  }

  get selectedProvider(): ProviderId { return this._selectedProvider; }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _ctx: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [this._extensionUri] };
    webviewView.webview.html = buildHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (msg && CONNECTION_COMMANDS.has(msg.command)) {
        await handleConnectionMessage(msg, this._connectionDeps());
        return;
      }
      switch (msg.command) {
        case 'setProvider':              this.setProvider(msg.provider as ProviderId); break;
        case 'setFallbackProvider':       this.setFallbackProvider(msg.provider as ProviderId); break;
        case 'setFallbackProviderEnabled':this.setFallbackProviderEnabled(msg.enabled as boolean); break;
        case 'addTask':     this._addTask(msg.text as string); break;
        case 'startLoop':   void vscode.commands.executeCommand('autodev.startTaskLoop'); break;
        case 'stopLoop':    void vscode.commands.executeCommand('autodev.stopTaskLoop'); break;
        case 'retryLoop':   void vscode.commands.executeCommand('autodev.retryLoop'); break;
        case 'openTask':    void this._openTaskLine(msg.line as number); break;
        case 'saveSettings': {
          const prev = loadSettings();
          // Merge with existing so MCP servers, profile sections, custom refs,
          // and other fields not present in the form are preserved.
          // `provider` is owned by setProvider()/workspaceState — never let a
          // form/quick-toggle payload persist it, or a *transient* fallback
          // provider (set during a rate-limit) would be written to disk as the
          // real provider and survive relaunch. Always keep the persisted value.
          // The `_explicit` marker always comes from disk, never the webview copy.
          // The webview holds masked secrets (secretMasking.ts). The office
          // binding never comes from the post: it stays as on disk, and the
          // invite-link field only decides keep / bind a new link / disconnect.
          const incoming = (msg.settings ?? {}) as AutodevSettings;
          let plan: ReturnType<typeof planSettingsSave<AutodevSettings>>;
          try {
            plan = planSettingsSave(prev, incoming, { fromForm: msg.fromForm === true });
          } catch (err) {
            if (err instanceof MaskedInputError) {
              // Nothing is saved; the message shows under the field.
              this._view?.webview.postMessage({ command: 'settingsFieldError', field: err.field, error: err.message });
              break;
            }
            throw err;
          }
          let binding = plan.binding;
          // A folder the AutoDev app manages keeps the app's office binding.
          if (binding.kind !== 'keep' && this._office?.managed && this._office.connected) {
            binding = { kind: 'keep' };
            vscode.window.showWarningMessage('AutoDev: The AutoDev app runs this folder\'s office connection. The invite link was not changed.');
          }
          const next: AutodevSettings = keepExplicitMarker(prev, { ...plan.next, provider: prev.provider });
          saveSettings(next);
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (root && binding.kind === 'bind') {
            try {
              await this._bindInviteLink(root, binding.wsUrl);
            } catch (err) {
              const error = redactOAuthText(err instanceof Error ? err.message : String(err));
              this._view?.webview.postMessage({ command: 'settingsFieldError', field: 'wsUrl', error: `Could not use that invite link: ${error}` });
            }
          }
          // A changed "resume session" toggle is the user's choice: mark it
          // explicit so the loop's one-time resumeSession migration never flips it.
          if (root && incoming && 'resumeSession' in incoming) {
            noteResumeSessionChoice(root, prev.resumeSession, next.resumeSession);
          }
          this._startWatcher();
          // Sync hooks when enabled/scope changes.
          // Re-load after save so wsUrl is parsed into serverApiKey/serverBaseUrl.
          const saved = loadSettings();
          if (root) { this._syncHooks(prev, saved, root); }
          // If the cozempic master switch was just turned on, run the (opt-in)
          // probe so the install banner / gated behavior update live. When off,
          // _push already suppresses the banner (pushes cozempicInstalled:true).
          this._refreshCozempic();
          this._push();
          void this.refreshConnections(true);
          vscode.window.showInformationMessage('AutoDev: Settings saved.');
          // A cleared invite link means Disconnect (it asks first, then unbinds).
          if (binding.kind === 'disconnect') {
            void handleConnectionMessage({ command: 'disconnectOffice' }, this._connectionDeps());
          }
          break;
        }
        case 'openSettings': void vscode.commands.executeCommand('autodev.openSettings'); break;
        case 'openFile': {
          const filePath = msg.filePath as string;
          if (filePath) {
            const uri = vscode.Uri.file(filePath);
            void vscode.workspace.openTextDocument(uri).then(doc => vscode.window.showTextDocument(doc));
          }
          break;
        }
        case 'newSession': {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (root) { clearSessionId(root, this._selectedProvider); this._push(); }
          break;
        }
        case 'selectSession': {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!root) {break;}
          const sid = String(msg.sessionId ?? '').trim();
          if (!sid) {
            clearSessionId(root, this._selectedProvider);
          } else {
            _saveSessionId(root, this._selectedProvider, sid);
          }
          this._push();
          break;
        }
        case 'compactSession': {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!root) {break;}
          const provider = this._selectedProvider;
          const sid = getSessionId(root, provider);
          if (!sid) { vscode.window.showWarningMessage('AutoDev: No active session to compact.'); break; }
          vscode.window.showInformationMessage('AutoDev: Running /compact…');
          taskLoopRunner.compact(root, provider).catch((e: unknown) => {
            vscode.window.showErrorMessage(`AutoDev: Compact failed: ${e instanceof Error ? e.message : String(e)}`);
          });
          break;
        }
        case 'archiveTodo': {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!root) {break;}
          // The archive rewrites TODO.md wholesale. If the loop is mid-task it
          // may be writing an [x] to the same file — two unsynchronized rewrites
          // can drop a task or resurrect a completed one. Block while running.
          if (taskLoopRunner.state === 'running') {
            vscode.window.showWarningMessage('AutoDev: Stop the task loop before archiving — it is currently writing to TODO.md.');
            break;
          }
          const settings = loadSettings();
          const todoPath = settings.todoPath || path.join(root, 'TODO.md');
          try {
            const pruned = pruneTodoToArchive(todoPath, root);
            if (pruned > 0) {
              vscode.window.showInformationMessage(`AutoDev: Archived ${pruned} completed task(s) -> DONE.md`);
            } else {
              vscode.window.showInformationMessage('AutoDev: No completed tasks to archive.');
            }
            this._refreshTasks();
          } catch (e) {
            vscode.window.showErrorMessage(`AutoDev: Archive failed: ${e instanceof Error ? e.message : String(e)}`);
          }
          break;
        }
        case 'renameSession': {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!root) {break;}
          const sid = getSessionId(root, this._selectedProvider);
          if (!sid) { vscode.window.showWarningMessage('AutoDev: No active session to rename.'); break; }
          const name = String(msg.name ?? '').trim();
          saveSessionName(root, sid, name || '');
          vscode.window.showInformationMessage(name ? `AutoDev: Session renamed to "${name}".` : 'AutoDev: Session name cleared.');
          this._push();
          break;
        }
        case 'getOpenCodeModels': {
          const view = this._view;
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { exec } = require('child_process') as typeof import('child_process');
          exec('opencode models', { encoding: 'utf8', timeout: 10_000 }, (_err, stdout) => {
            const models = (stdout ?? '').split('\n').map((l: string) => l.trim()).filter(Boolean).sort();
            view?.webview.postMessage({ command: 'opencodeModels', models });
          });
          break;
        }
        case 'saveMcpBulk': {
          // Global Save All & Sync — full replace of user MCP entries directly
          // in <root>/.mcp.json. We no longer touch .autodev/settings.json's
          // mcpServers field (it's been retired — .mcp.json is the source).
          const rootForMcp = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          // Bearer headers and secret env values arrive masked: put the saved
          // values back; a value pasted next to a mask is kept or refused (secretMasking.ts).
          let entries: Record<string, {
            command?: string; args?: string[]; env?: Record<string, string>; enabled?: boolean;
            type?: string; url?: string; headers?: Record<string, string>;
          }>;
          try {
            // A renamed custom card's secrets are looked up under the name it was sent under.
            const renames: Record<string, string> = {};
            if (msg.renames && typeof msg.renames === 'object') {
              for (const [to, from] of Object.entries(msg.renames as Record<string, unknown>)) {
                if (typeof from === 'string' && from) { renames[to] = from; }
              }
            }
            entries = restoreMaskedMcp(rootForMcp ? loadProjectUserMcp(rootForMcp) : {}, (msg.entries ?? {}) as typeof entries, renames);
          } catch (err) {
            if (err instanceof MaskedInputError) {
              this._view?.webview.postMessage({ command: 'mcpFieldError', field: err.field, error: err.message });
              break;
            }
            throw err;
          }
          // Only ENABLED entries land in .mcp.json (Claude/grok read it directly and
          // ignore enabled:false). saveProjectUserMcp routes disabled ones to the
          // owner-only .autodev/mcp-disabled.json so their credentials survive.
          // Remote entries (type/url/headers — e.g. SyntheticMem) are carried through
          // verbatim; stdio entries keep command/args/env.
          const allForMcp: Record<string, {
            command?: string; args?: string[]; env?: Record<string, string>; enabled?: boolean;
            type?: string; url?: string; headers?: Record<string, string>;
          }> = {};
          for (const [name, e] of Object.entries(entries)) {
            if (!e) {continue;}
            if (typeof e.url === 'string' && e.url) {
              allForMcp[name] = { type: e.type ?? 'http', url: e.url, ...(e.headers ? { headers: e.headers } : {}), ...(e.enabled === false ? { enabled: false } : {}) };
            } else {
              allForMcp[name] = { command: e.command, args: e.args, ...(e.env ? { env: e.env } : {}), ...(e.enabled === false ? { enabled: false } : {}) };
            }
          }
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!root) {
            this._view?.webview.postMessage({ command: 'mcpFieldError', error: 'Open a folder first.' });
            break;
          }
          this._announceMcpSave = true;
          this._mcpSaveNotice = null;
          this._mcpSaveError = null;
          try {
            // Built-in checkboxes are already in disabledBuiltinMcp. saveUserMcp
            // writes the user rows; sync adds the ticked built-ins and fans the
            // set out, including on a folder the app manages.
            saveUserMcp(root, allForMcp as Parameters<typeof saveUserMcp>[1]);
            try {
              applyAllSkills(root);
              applyMcpSkills(root, loadSettings());
            } catch { /* ignore */ }
            const saved = await this._syncAndPushMcpAsync();
            if (saved && this._mcpSaveNotice) {
              vscode.window.showInformationMessage(`AutoDev: ${this._mcpSaveNotice}`);
            }
          } catch (err) {
            this._announceMcpSave = false;
            const text = err instanceof Error ? err.message : String(err);
            this._mcpSaveError = text;
            this._view?.webview.postMessage({ command: 'mcpFieldError', error: text });
          }
          break;
        }
        case 'removeMcpEntry': {
          const name = String(msg.name ?? '').trim();
          if (!name) {break;}
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (root && !removeUserMcp(root, name)) {
            // The office row and the built-in names are not deleted from here.
            this._view?.webview.postMessage({ command: 'mcpFieldError', error: `'${name}' was left in .mcp.json.` });
            break;
          }
          this._syncAndPushMcp();
          vscode.window.showInformationMessage(`AutoDev: '${name}' removed.`);
          break;
        }
        case 'toggleBuiltinMcp': {
          const name = String(msg.name ?? '').trim();
          const enabled = !!msg.enabled;
          if (!name) {break;}
          const current = loadSettings();
          const set = new Set(current.disabledBuiltinMcp ?? []);
          if (enabled) {set.delete(name);} else {set.add(name);}
          saveSettings({ ...current, disabledBuiltinMcp: [...set] });
          this._syncAndPushMcp();
          break;
        }
        case 'detectCreativeApps': {
          // Detected creative apps → enable MCP. Uses the CLI's buildDetect so the
          // extension and `autodev mcp detect` agree on results (single source).
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!root) { this._view?.webview.postMessage({ command: 'creativeAppsDetect', apps: [] }); break; }
          try {
            const result = buildDetect(root);
            this._view?.webview.postMessage({ command: 'creativeAppsDetect', apps: result.apps });
          } catch (err) {
            this._view?.webview.postMessage({
              command: 'creativeAppsDetect', apps: [],
              error: String(err instanceof Error ? err.message : err),
            });
          }
          break;
        }
        case 'enableCreativeApp': {
          // Build the platform-aware server spec + merge into .mcp.json, then
          // propagate EXACTLY as saveMcpBulk does (applyAllSkills/applyMcpSkills
          // + syncProjectMcpServers via _syncAndPushMcp) — no new write path.
          const appRaw = String(msg.app ?? '').trim();
          if (appRaw !== 'blender' && appRaw !== 'gimp') {break;}
          const app = appRaw as CreativeAppId;
          const gimpClient = typeof msg.gimpClient === 'string' && msg.gimpClient.trim() ? msg.gimpClient.trim() : undefined;
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!root) {break;}
          try {
            const entry = catalogEntry(app, process.platform);
            const server = serverSpecFor(app, process.platform, { gimpClientPath: gimpClient });
            const user = loadProjectUserMcp(root);
            user[entry.serverName] = server;
            saveUserMcp(root, user);
            // Mirror saveMcpBulk so the server reaches every provider config.
            try { applyAllSkills(root); applyMcpSkills(root, loadSettings()); } catch { /* ignore */ }
            this._syncAndPushMcp();
            const isStub = app === 'gimp' && !gimpClient;
            this._view?.webview.postMessage({
              command: 'creativeAppEnableResult',
              app, ok: true, stub: isStub, serverName: entry.serverName,
              postSetup: entry.postSetup, notes: entry.notes,
            });
            vscode.window.showInformationMessage(
              `AutoDev: ${entry.name} MCP server enabled — finish the setup steps shown in the panel.`,
            );
          } catch (err) {
            this._view?.webview.postMessage({
              command: 'creativeAppEnableResult', app, ok: false,
              error: String(err instanceof Error ? err.message : err),
            });
            vscode.window.showErrorMessage(`AutoDev: Enable ${app} failed — ${err instanceof Error ? err.message : String(err)}`);
          }
          break;
        }
        case 'disableCreativeApp': {
          const appRaw = String(msg.app ?? '').trim();
          if (appRaw !== 'blender' && appRaw !== 'gimp') {break;}
          const app = appRaw as CreativeAppId;
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!root) {break;}
          const entry = catalogEntry(app, process.platform);
          removeUserMcp(root, entry.serverName);
          this._syncAndPushMcp();
          vscode.window.showInformationMessage(`AutoDev: ${entry.name} MCP server disabled.`);
          break;
        }
        case 'enableSyntheticmem': {
          const result = await this._enableSyntheticmem(String(msg.key ?? '').trim());
          this._view?.webview.postMessage({ command: 'syntheticmemResult', ...result });
          if (result.ok) { vscode.window.showInformationMessage('AutoDev: SyntheticMem memory server enabled — synced to every provider.'); }
          break;
        }
        case 'fetchSyntheticmemDemoKey': {
          // Free, anonymous 24h demo key — fetched via the CLI helper (single source
          // of truth for the endpoint) and turned on here. The key stays in the
          // extension: the webview only hears that it worked. Never logged.
          const entry = remoteCatalogEntry('syntheticmem');
          if (!entry) {break;}
          try {
            const demo = await fetchRemoteDemoKey(entry);
            // Remember which key is the demo one (a hash, not the key) so the
            // card can say it expires. A pasted key never matches it.
            await this._context.workspaceState.update(MEMORY_DEMO_STATE_KEY, demoMarkerFor(demo.key, demo.ttlHours, Date.now()));
            const enabled = await this._enableSyntheticmem(demo.key);
            if (!enabled.ok) { throw new Error(enabled.error || 'Could not turn on the demo key.'); }
            this._view?.webview.postMessage({ command: 'syntheticmemDemoKey', ok: true, ttlHours: demo.ttlHours ?? 24 });
          } catch (err) {
            this._view?.webview.postMessage({
              command: 'syntheticmemDemoKey', ok: false,
              error: String(err instanceof Error ? err.message : err),
            });
          }
          break;
        }
        case 'installCreativePrereq': {
          // Open a terminal running the trusted, platform-specific install hint
          // for a creative-app prerequisite (uvx / python). The command string is
          // recomputed here from the catalog — never taken from the webview — so a
          // workspace can't inject a shell command.
          const id = String(msg.prereq ?? '').trim();
          const cmd = (id === 'uvx' || id === 'uv') ? uvInstallHint(process.platform)
            : id === 'python' ? pythonInstallHint(process.platform)
            : '';
          if (!cmd) {break;}
          const term = vscode.window.createTerminal(`Install: ${id}`);
          term.show(true);
          term.sendText(cmd);
          break;
        }
        case 'openAgentProfile': {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (root) {
            const profilePath = path.join(root, ...AGENT_PROFILE_FILE.split('/'));
            if (!fs.existsSync(profilePath)) {
              try { rebuildProfile(root); } catch { /* ignore, file may not exist yet */ }
            }
            if (fs.existsSync(profilePath)) {
              void vscode.window.showTextDocument(vscode.Uri.file(profilePath));
            } else {
              vscode.window.showWarningMessage('AutoDev: program.md not found. Save the profile first to generate it.');
            }
          }
          break;
        }
        case 'saveProfileSections': {
          const sections = (msg.sections ?? []) as string[];
          const customRefs = (msg.customRefs ?? []) as string[];
          const current = loadSettings();
          saveSettings({ ...current, enabledProfileSections: sections, customProfileRefs: customRefs });
          // Immediately rebuild program.md and inject reference into CLAUDE.md / AGENTS.md
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (root) {
            try { rebuildProfile(root); } catch (err) {
              vscode.window.showErrorMessage(`AutoDev: Profile rebuild failed — ${(err as Error).message}`);
            }
          }
          this._push();
          vscode.window.showInformationMessage('AutoDev: Profile saved and program.md rebuilt.');
          break;
        }
        case 'installMcpServer': {
          // Find the target server (built-in or user-configured) by name and
          // open a terminal running the right install command (npm i -g pkg /
          // uv tool install pkg / uv self-install). After it returns, we
          // invalidate the install-check cache and push so badges update.
          const name = String(msg.name ?? '').trim();
          if (!name) {break;}
          const builtin = DEFAULT_MCP_SERVERS.find(s => s.name === name);
          // Built-ins come from the catalog. A workspace .mcp.json entry is
          // probed only through safeProjectProbeTarget, which never forwards
          // the project's command or args (the checker shells `npm ls <pkg>`).
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          const projectEntry = !builtin && root ? loadProjectUserMcp(root)[name] : undefined;
          const target = builtin
            ? { command: builtin.command, args: builtin.args }
            : (projectEntry ? safeProjectProbeTarget(projectEntry) : null);
          if (!target) {
            if (!builtin && projectEntry) {
              vscode.window.showErrorMessage(
                `AutoDev: refusing to install '${name}' — its package name is not a valid npm package.`,
              );
            }
            break;
          }
          // Async probe — must not block the extension host.
          checkMcpInstallAsync({ command: target.command, args: target.args }).then(info => {
            // installCommandFor interpolates info.pkg into `npm install -g ${pkg}`
            // and that string is typed into a shell terminal. Reject anything
            // that is not a bare npm package name, including a leading dash.
            if (info.pkg && !isSafeNpmPackageName(info.pkg)) {
              vscode.window.showErrorMessage(
                `AutoDev: refusing to install '${name}' — its package name is not a valid npm package.`,
              );
              return;
            }
            const cmd = installCommandFor(info);
            if (!cmd) {
              if (info.status === 'missing-runner' && (info.runner === 'npx' || info.runner === 'node' || info.runner === 'npm')) {
                vscode.env.openExternal(vscode.Uri.parse('https://nodejs.org/'));
              } else {
                vscode.window.showWarningMessage(
                  `AutoDev: no automatic install for '${name}' (${info.status}, runner=${info.runner}). Install manually.`,
                );
              }
              return;
            }
            const term = vscode.window.createTerminal(`Install: ${name}`);
            term.show(true);
            term.sendText(cmd);
            setTimeout(() => { invalidateMcpInstallCache(); this._refreshMcpInstall(); }, 6000);
          });
          break;
        }
        case 'rebuildCopilotNative': {
          const npmRoot = copilotNpmRoot();
          const term = vscode.window.createTerminal('Rebuild: Copilot native');
          term.show(true);
          term.sendText(`cd ${JSON.stringify(npmRoot)} && npm rebuild`);
          // Clear the cached SDK import so the next prompt re-loads the freshly built binary
          setTimeout(() => { clearCopilotSdkCache(); }, 30000);
          vscode.window.showInformationMessage(`AutoDev: Running npm rebuild in ${npmRoot} — check the terminal for output.`);
          break;
        }
        case 'testMcpEmail': {
          // Live test: spawn the actual mcp-email-server with the form env,
          // run init + tools/list + an IMAP-reading tool, post result back.
          const view = this._view;
          // The password arrives masked: test with the saved one (or a new one pasted over the mask).
          const testRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          const savedEmail = testRoot ? loadProjectUserMcp(testRoot)['zerolib-email'] : undefined;
          let env: Record<string, string>;
          try {
            env = restoreMaskedEnv(savedEmail?.env, (msg.env ?? {}) as Record<string, unknown>, 'zerolib-email');
          } catch (err) {
            view?.webview.postMessage({ command: 'mcpEmailTestResult', result: { ok: false, message: err instanceof Error ? err.message : String(err), steps: [] } });
            break;
          }
          (async () => {
            const r = await testEmailViaMcp(env as Parameters<typeof testEmailViaMcp>[0]);
            view?.webview.postMessage({ command: 'mcpEmailTestResult', result: r });
          })().catch(err => {
            view?.webview.postMessage({
              command: 'mcpEmailTestResult',
              result: { ok: false, message: 'Test crashed: ' + String(err), steps: [] },
            });
          });
          break;
        }
        case 'installProvider': {
          // Open a terminal running the selected provider's install command.
          const meta = PROVIDER_META[this._selectedProvider];
          if (!meta) {break;}
          const term = vscode.window.createTerminal(`Install: ${PROVIDERS[this._selectedProvider]?.label ?? this._selectedProvider}`);
          term.show(true);
          term.sendText(meta.install);
          // Re-probe after the install likely finished so the badge/banner clear.
          this._binInstalled = {};
          this._binPath = {};
          setTimeout(() => this._probeSelectedProvider(), 15000);
          break;
        }
        case 'signInProvider': {
          const meta = PROVIDER_META[this._selectedProvider];
          if (!meta) {break;}
          const term = vscode.window.createTerminal(`Sign in: ${PROVIDERS[this._selectedProvider]?.label ?? this._selectedProvider}`);
          term.show(true);
          term.sendText(meta.auth);
          break;
        }
        case 'openProviderDocs': {
          const meta = PROVIDER_META[this._selectedProvider];
          if (meta) { void vscode.env.openExternal(vscode.Uri.parse(meta.docs)); }
          break;
        }
        case 'addExampleTask': {
          this._addTask('Write a short README section describing what this project does');
          break;
        }
        case 'openFolder': {
          void vscode.commands.executeCommand('workbench.action.files.openFolder');
          break;
        }
      }
    });

    webviewView.onDidDispose(() => {
      this._watcher?.dispose(); this._watcher = undefined;
      this._sessionWatcher?.dispose(); this._sessionWatcher = undefined;
      this._settingsWatcher?.dispose(); this._settingsWatcher = undefined;
      this._presenceWatcher?.dispose(); this._presenceWatcher = undefined;
      this._mcpWatcher?.dispose(); this._mcpWatcher = undefined;
      if (this._presenceTimer) { clearTimeout(this._presenceTimer); this._presenceTimer = undefined; }
      this._lastConnections = '';
      if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = undefined; }
      // Clear the view reference so any late async postMessage (opencode models
      // probe, MCP install re-push, email test) no-ops instead of throwing
      // "Webview is disposed" — optional chaining guards undefined, not a
      // disposed-but-non-null view.
      this._view = undefined;
    });
    webviewView.onDidChangeVisibility(() => { if (webviewView.visible) { this._refreshTasks(); void this.refreshConnections(); } });

    this._cozempicInstalled = null; // re-check each time the panel opens
    this._startWatcher();
    this._refreshTasks();
    void this.refreshConnections(true);
    // Defer background probes so the webview's service worker has time to
    // register before we spawn child processes that hog the event loop.
    setTimeout(() => { this._refreshCozempic(); this._probeSelectedProvider(); }, 1500);
    setTimeout(() => this._refreshMcpInstall(), 8000);
    if (this._selectedProvider === 'opencode-cli') { this._refreshOpenCodeSessions(); }
  }

  setLoopState(state: LoopState, task?: string): void {
    const previous = this._loopState;
    this._loopState = state;
    this._loopTask = task;
    // A new Start reports its own WebSocket lines; a stopped loop has no socket.
    // "removed" stays after the loop stops so the card can say why; it only
    // counts while the binding is still that agent (connectionState wsDescribes).
    if (previous === 'idle' && state !== 'idle') {
      this._ws = undefined;
      // The loop just read its binding (editor Start after the token inject,
      // the palette Restart, /restart, or the CLI's own restart): remember it.
      const bound = loadSettings();
      this._loopBinding = bound.serverBaseUrl && bound.webhookSlug ? { host: bound.serverBaseUrl, slug: bound.webhookSlug } : undefined;
    }
    if (state === 'idle' && this._ws?.state !== 'removed') { this._ws = undefined; }
    if (state === 'idle') { this._loopBinding = undefined; }
    // Re-read TODO.md from disk so the sidebar always reflects the latest file
    // state (e.g. a task the loop just marked done). _refreshTasks() calls _push().
    this._refreshTasks();
    if (previous !== state) { void this.refreshConnections(); }
  }

  /**
   * Every task-loop log line passes through here (extension.ts). The loop does
   * not expose its socket, so its WebSocket lines are the live office status.
   */
  noteLoopLog(line: string): void {
    const event = classifyLoopLog(line);
    if (!event) { return; }
    const next = mergeWsSignal(this._ws, event);
    if (JSON.stringify(next) === JSON.stringify(this._ws)) { return; }
    this._ws = next;
    void this.refreshConnections();
  }

  /**
   * Re-read every connection source and re-render both cards. Calls made while
   * one is queued join it. Posts only when the HTML changed, unless `force`
   * (a user action: its optimistic spinner must clear).
   */
  refreshConnections(force = false): Promise<void> {
    if (force) { this._connForce = true; }
    if (this._connQueued) { return this._connChain; }
    this._connQueued = true;
    this._connChain = this._connChain
      .then(async () => {
        this._connQueued = false;
        await this._postConnections();
      })
      .catch(() => { /* a failed read keeps the last card */ });
    return this._connChain;
  }

  /**
   * Passive MCP check (reads files, starts no server). The sign-in cards gain
   * "Check MCP setup" when a server will not start, or its connection timed out or failed.
   * A good answer is reused for 30 minutes. A failure waits a minute, then two,
   * doubling up to 30 minutes, and a success starts that wait over. Calling
   * this on every redraw hits that cache; it does not start another process.
   */
  private _requestMcpCheck(root: string): void {
    void runMcpDoctor(root, {}, { extensionPath: this._extensionUri.fsPath })
      .then((summary) => this._applyMcpDoctor(root, summary));
  }

  /** A finished check (passive, the command, or Repair) updates the card links. */
  private _applyMcpDoctor(dir: string, summary: DoctorSummary): void {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root || path.resolve(root) !== path.resolve(dir)) { return; }
    // A passive answer that was already cached can finish after a newer full
    // check. Its checkedAt is older, so it must not put the old flags back.
    const at = summary.ok ? summary.checkedAt : (summary.checkedAt ?? 0);
    if (at < this._mcpResultAt) { return; }
    if (at > this._mcpResultAt) { this._mcpResultAt = at; }
    const flags = mcpCardFlags(summary);
    if (flags.office === this._mcpOfficeBroken && flags.memory === this._mcpMemoryBroken) { return; }
    this._mcpOfficeBroken = flags.office;
    this._mcpMemoryBroken = flags.memory;
    void this.refreshConnections();
  }

  private async _postConnections(): Promise<void> {
    const force = this._connForce;
    this._connForce = false;
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    let office: OfficeConnection | undefined;
    let memory: MemoryConnection | undefined;
    if (root) {
      office = resolveOfficeConnection(await collectOfficeSources(this._context, root, {
        loopState: this._loopState,
        ...(this._ws ? { ws: this._ws } : {}),
        ...(this._loopBinding ? { loopBinding: this._loopBinding } : {}),
      }));
      memory = resolveMemoryConnection(await collectMemorySources(this._context, root));
    }
    this._office = office;
    this._memory = memory;
    if (root && this._view) { this._requestMcpCheck(root); }
    this._noteBindingChanges(office, memory);
    this._armPresenceTimer(office);
    const payload = {
      command: 'connections',
      officeHtml: renderOfficeCard(office, latestSignIn('office'), !!root, {
        ...(this._extensionVersion ? { extensionVersion: this._extensionVersion } : {}),
        mcpBroken: this._mcpOfficeBroken,
      }),
      // Richer than the settings-only line once the office card has a name.
      // Always sent once the office is resolved, so a loop found elsewhere clears it.
      ...(office ? { mcpStatusLine: office.viaMcp ? (office.statusHint ?? '') : '' } : {}),
      memoryHtml: renderMemoryPanel(memory, latestSignIn('memory'), Date.now(), {
        mcpBroken: this._mcpMemoryBroken,
      }),
      memoryBadgeHtml: renderMemoryBadge(memory),
      memoryConnected: !!memory?.connected,
      memoryHasEntry: !!memory && (memory.connected || memory.off),
    };
    const json = JSON.stringify(payload);
    if (!force && json === this._lastConnections) { return; }
    this._lastConnections = json;
    await this._view?.webview.postMessage(payload);
  }

  /**
   * A new binding (sign-in, pasted invite, CLI connect, Disconnect) starts
   * clean: an old "Removed" from a stopped loop and an old sign-in error no
   * longer describe it.
   */
  private _noteBindingChanges(office: OfficeConnection | undefined, memory: MemoryConnection | undefined): void {
    const officeKey = office?.connected ? `${office.host}|${office.agentSlug}|${office.tokenHint}` : '';
    if (officeKey !== this._officeBinding) {
      const hadBinding = this._officeBinding !== '';
      this._officeBinding = officeKey;
      if (hadBinding && this._loopState === 'idle' && this._ws?.state === 'removed') { this._ws = undefined; }
      const event = latestSignIn('office');
      if (officeKey && event && (event.phase === 'failed' || event.phase === 'cancelled')) { clearSignIn('office'); }
    }
    const memoryKey = memory?.connected ? `${memory.host}|${memory.tokenHint}` : '';
    if (memoryKey !== this._memoryBinding) {
      this._memoryBinding = memoryKey;
      const event = latestSignIn('memory');
      if (memoryKey && event && (event.phase === 'failed' || event.phase === 'cancelled')) { clearSignIn('memory'); }
    }
  }

  /**
   * "Online" from another process's presence lock ends when the lock goes
   * stale (a crashed loop stops rewriting it, and then no file event comes).
   * One timer for that moment, not polling.
   */
  private _armPresenceTimer(office: OfficeConnection | undefined): void {
    if (this._presenceTimer) { clearTimeout(this._presenceTimer); this._presenceTimer = undefined; }
    if (!office?.presenceUntil || !this._view) { return; }
    const wait = Math.max(0, office.presenceUntil - Date.now()) + 1_000;
    this._presenceTimer = setTimeout(() => {
      this._presenceTimer = undefined;
      void this.refreshConnections();
    }, wait);
  }

  private _onSignInEvent(event: SignInEvent): void {
    // The card shows a finished connection itself; only a spinner or a problem needs the event.
    if (event.phase === 'connected' || event.phase === 'idle') { clearSignIn(event.target); }
    // A finished office sign-in is a new binding: a stopped loop's "Removed" is about the old one.
    if (event.phase === 'connected' && event.target === 'office' && this._loopState === 'idle') { this._ws = undefined; }
    void this.refreshConnections(true);
  }

  private _connectionDeps(): ConnectionDeps {
    const notConnected: OfficeConnection = {
      connected: false, setup: 'folder', managed: false, selfHosted: false,
      status: 'offline', statusLabel: 'Not connected', canDisconnect: false,
      onlineElsewhere: false, canRestart: false,
    };
    const noMemory: MemoryConnection = { connected: false, off: false, statusLabel: 'Not connected' };
    const loopBusy = (): boolean => taskLoopRunner.state !== 'idle';
    const stopLoop = async (): Promise<void> => {
      if (taskLoopRunner.state === 'running' || taskLoopRunner.state === 'paused') {
        await vscode.commands.executeCommand('autodev.stopTaskLoop');
      }
      // The stop tells the office "offline" before it closes the socket. Bounded wait.
      for (let waited = 0; loopBusy() && waited < 10_000; waited += 200) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (loopBusy()) { this._logLine(`Office: the loop is still ${taskLoopRunner.state} after 10 s; going on.`); }
    };
    return {
      workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      runConnect: (mode) => vscode.commands.executeCommand('autodev.connectOffice', mode),
      pickOfficeMode: async (current) => {
        const picked = await vscode.window.showQuickPick(switchOfficeChoices(current), {
          title: 'AutoDev: Switch office',
          placeHolder: 'Sign in again, or connect this folder to another office',
          ignoreFocusOut: true,
        });
        return picked?.mode;
      },
      cancelSignIn: () => cancelOAuthSignIn(),
      office: async () => {
        await this.refreshConnections();
        return this._office ?? notConnected;
      },
      openExternal: (url) => vscode.env.openExternal(vscode.Uri.parse(url)),
      confirm: async (message, detail, action) => {
        const picked = await vscode.window.showWarningMessage(message, { modal: true, detail }, action);
        return picked === action;
      },
      loopActive: loopBusy,
      stopLoop,
      restartLoop: async () => {
        await stopLoop();
        if (loopBusy()) { return; }
        // Start injects this workspace's OAuth record and reads the current binding.
        await vscode.commands.executeCommand('autodev.startTaskLoop');
      },
      memory: async () => {
        await this.refreshConnections();
        return this._memory ?? noMemory;
      },
      memoryKept: async () => { this._push(); },
      checkDisconnect: (root) => {
        try { planOfficeUnbind(root); return undefined; }
        catch (err) { return err instanceof Error ? err.message : String(err); }
      },
      disconnectOffice: async (root) => {
        const result = await disconnectOffice(this._context, root);
        this._ws = undefined;
        return result;
      },
      disconnectMemory: async (root) => {
        const removed = await disconnectSyntheticMem(this._context, root);
        await this._context.workspaceState.update(MEMORY_DEMO_STATE_KEY, undefined);
        return removed;
      },
      afterMemoryRemoved: async () => {
        await this._syncAndPushMcpAsync();
        this._view?.webview.postMessage({ command: 'syntheticmemResult', ok: true, removed: true });
      },
      refresh: () => this.refreshConnections(true),
      checkMcp: () => vscode.commands.executeCommand('autodev.checkMcpSetup'),
      notify: (kind, text) => {
        if (kind === 'error') { void vscode.window.showErrorMessage(text); }
        else if (kind === 'warn') { void vscode.window.showWarningMessage(text); }
        else { void vscode.window.showInformationMessage(text); }
      },
    };
  }

  /**
   * Turn SyntheticMem on with `key`. Remote server spec from the CLI catalog
   * (remoteServerSpec injects the bearer), written and synced exactly as
   * enableCreativeApp does. MASKED_SECRET means "the key already saved here":
   * the saved entry is switched back on and this workspace's OAuth record is
   * kept, so a later Disconnect can still revoke that key. A different key
   * replaces the OAuth record. The key is never logged.
   */
  private async _enableSyntheticmem(key: string): Promise<{ ok: boolean; error?: string; field?: string }> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const entry = remoteCatalogEntry('syntheticmem');
    if (!root || !entry) { return { ok: false, error: 'Open a folder first.' }; }
    if (!key) { return { ok: false, error: 'A key is required.' }; }
    if (key !== MASKED_SECRET && key.includes('•')) {
      // Typed or pasted next to the mask: keep the new key if that part is one, never the mix.
      try { key = resolveSecretInput(key, undefined, isBareToken, 'mcpSynthmem_key', 'The agent key') ?? ''; }
      catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
    }
    try {
      const user = loadProjectUserMcp(root);
      if (key === MASKED_SECRET) {
        const saved = user[entry.id];
        if (!saved) { return { ok: false, error: 'No key is saved here. Sign in, paste a key, or get a demo key.' }; }
        const { enabled: _wasOff, ...on } = saved as typeof saved & { enabled?: boolean };
        void _wasOff;
        user[entry.id] = on;
      } else {
        let stored: ReturnType<typeof parseStoredMemoryToken>;
        try { stored = parseStoredMemoryToken(await this._context.secrets.get(memorySecretKey(root))); } catch { stored = undefined; }
        const ownSignIn = !!stored && stored.accessToken === key;
        // A pasted key replaces this workspace's OAuth record so a later sync
        // does not write the old bearer back.
        if (!ownSignIn) { await clearMemoryOAuthSecret(this._context, root); }
        const server = remoteServerSpec(entry, key);
        if (ownSignIn && stored) { server.url = stored.mcpUrl; }
        server._meta = { ...(server._meta || {}), catalogId: entry.id };
        user[entry.id] = server;
      }
      saveUserMcp(root, user);
      try { applyAllSkills(root); applyMcpSkills(root, loadSettings()); } catch { /* ignore */ }
      this._syncAndPushMcp();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err instanceof Error ? err.message : err) };
    }
  }

  /**
   * Bind a new invite link typed in Settings, with the same CLI connect code
   * a pasted link uses. It is not an OAuth token: drop this workspace's OAuth
   * record (not revoked) so the next Start does not write that key back.
   */
  private async _bindInviteLink(root: string, wsUrl: string): Promise<void> {
    applyWsUrl(root, wsUrl, { reenableOfficeMcp: true });
    if (clearOfficeMcpOptOut(root)) { syncWorkspaceMcp(root); }
    await clearCurrentOfficeSecret(this._context, root);
    await this._context.workspaceState.update(OFFICE_WEB_HINT_STATE_KEY, undefined);
    protectCredentialCopies(root);
  }

  /** extension.ts passes its output-channel logger. */
  setLogger(log: (msg: string) => void): void { this._logLine = log; }

  setClaudeActivity(activity: string | undefined): void {
    this._claudeActivity = activity;
    this._push();
  }

  setProvider(id: ProviderId): void {
    this._selectedProvider = id;
    this._context.workspaceState.update(PROVIDER_KEY, id);
    const current = loadSettings();
    saveSettings({ ...current, provider: id });
    this._push();
    this._probeSelectedProvider(); // Step-0 readiness for the newly-selected CLI
    if (id === 'opencode-cli') { this._refreshOpenCodeSessions(); }
  }

  /** Transiently switch the active provider without persisting (used by fallback logic). */
  setActiveProviderTransient(id: ProviderId): void {
    this._selectedProvider = id;
    this._push();
  }

  setFallbackProvider(id: ProviderId): void {
    this._fallbackProvider = id;
    this._context.workspaceState.update(FALLBACK_PROVIDER_KEY, id);
    const current = loadSettings();
    saveSettings({ ...current, fallbackProvider: id });
    this._push();
  }

  setFallbackProviderEnabled(enabled: boolean): void {
    this._fallbackProviderEnabled = enabled;
    this._context.workspaceState.update(FALLBACK_ENABLED_KEY, enabled);
    const current = loadSettings();
    saveSettings({ ...current, fallbackProviderEnabled: enabled });
    this._push();
  }

  get fallbackProvider(): ProviderId { return this._fallbackProvider; }
  get fallbackProviderEnabled(): boolean { return this._fallbackProviderEnabled; }

  refresh(): void { this._refreshTasks(); void this.refreshConnections(true); }

  private _addTask(text: string): void {
    if (!text.trim()) { return; }
    if (text.trim().toLowerCase() === '/restart') {
      void vscode.commands.executeCommand('autodev.restartTaskLoop');
      return;
    }
    if (text.trim().toLowerCase() === '/clear') {
      void vscode.commands.executeCommand('autodev.clearSession');
      return;
    }
    if (text.trim().toLowerCase() === '/archive') {
      void vscode.commands.executeCommand('autodev.archiveTodo');
      return;
    }
    if (text.trim().toLowerCase() === '/export') {
      void vscode.commands.executeCommand('autodev.exportAgent');
      return;
    }
    if (text.trim().toLowerCase() === '/import') {
      void vscode.commands.executeCommand('autodev.importAgent');
      return;
    }
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { vscode.window.showWarningMessage('AutoDev: No workspace folder open.'); return; }
    const settings = loadSettings();
    const todoPath = settings.todoPath || path.join(root, 'TODO.md');
    todoWriter.append(todoPath, text.trim())
      .then(() => this._refreshTasks())
      .catch((e: unknown) => {
        // The webview already cleared the input on submit — without feedback the
        // user thinks the task was added when the write actually failed
        // (read-only TODO.md, bad todoPath, missing parent dir, ENOENT…).
        vscode.window.showErrorMessage(`AutoDev: Could not add task — ${e instanceof Error ? e.message : String(e)}`);
      });
  }

  private _startWatcher(): void {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { return; }
    const settings = loadSettings();
    const todoPath = settings.todoPath || path.join(root, 'TODO.md');
    this._watcher?.dispose();
    this._watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(path.dirname(todoPath), path.basename(todoPath))
    );
    const notify = () => { this._lastNotifyTime = Date.now(); this._refreshTasks(); };
    this._watcher.onDidChange(notify);
    this._watcher.onDidCreate(notify);
    this._watcher.onDidDelete(() => { this._lastNotifyTime = Date.now(); this._tasks = []; this._push(); });

    // Watch .autodev/session-state.json so the session ID badge updates immediately
    // when the dispatcher saves a new ID (probe result, post-task capture, etc.).
    this._sessionWatcher?.dispose();
    this._sessionWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, '.autodev/session-state.json')
    );
    const sessionNotify = () => {
      if (this._selectedProvider === 'opencode-cli') { this._refreshOpenCodeSessions(); }
      else { this._push(); }
    };
    this._sessionWatcher.onDidChange(sessionNotify);
    this._sessionWatcher.onDidCreate(sessionNotify);

    // Watch the settings file so the settings tab refreshes when edited externally.
    // Watches both the canonical (.autodev/settings.json) and legacy (.vscode/autodev.json)
    // locations so existing workspaces keep working until they migrate.
    this._settingsWatcher?.dispose();
    this._settingsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, '{.autodev/settings.json,.vscode/autodev.json}')
    );
    const settingsNotify = () => {
      forgetMcpDoctor(root);
      this._push();
      void this.refreshConnections();
    };
    this._settingsWatcher.onDidChange(settingsNotify);
    this._settingsWatcher.onDidCreate(settingsNotify);
    this._settingsWatcher.onDidDelete(settingsNotify);

    // Connection sources other tools write: the loop's live-presence lock
    // (another window, a terminal `autodev start`, the AutoDev app) and the
    // MCP files `autodev mcp add syntheticmem` edits. Events only, no polling.
    const connectionsNotify = () => { void this.refreshConnections(); };
    const mcpNotify = () => {
      forgetMcpDoctor(root);
      void this.refreshConnections();
    };
    this._presenceWatcher?.dispose();
    this._presenceWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, '.autodev/ws-presence.lock')
    );
    this._presenceWatcher.onDidChange(connectionsNotify);
    this._presenceWatcher.onDidCreate(connectionsNotify);
    this._presenceWatcher.onDidDelete(connectionsNotify);
    this._mcpWatcher?.dispose();
    this._mcpWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, '{.mcp.json,.autodev/mcp-disabled.json}')
    );
    this._mcpWatcher.onDidChange(mcpNotify);
    this._mcpWatcher.onDidCreate(mcpNotify);
    this._mcpWatcher.onDidDelete(mcpNotify);

    // Fallback: check TODO.md mtime every 30 s and refresh if it changed
    // externally (e.g. edited in another editor or by a script). This catches
    // missed fs events on Linux/WSL where inotify can silently drop events.
    if (this._pollTimer) { clearInterval(this._pollTimer); }
    this._lastKnownMtime = this._readTodoMtime(todoPath);
    this._pollTimer = setInterval(() => {
      const mtime = this._readTodoMtime(todoPath);
      if (mtime !== this._lastKnownMtime) {
        this._lastKnownMtime = mtime;
        this._refreshTasks();
      }
    }, 30_000);
  }

  private async _openTaskLine(line: number): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { return; }
    const settings = loadSettings();
    const todoPath = settings.todoPath || path.join(root, 'TODO.md');
    const uri = vscode.Uri.file(todoPath);
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    const pos = new vscode.Position(Math.max(0, line - 1), 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  }

  /** Returns the last-modified timestamp (ms) of todoPath, or 0 on error. */
  private _readTodoMtime(todoPath: string): number {
    try { return fs.statSync(todoPath).mtimeMs; } catch { return 0; }
  }

  private _refreshTasks(): void {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { this._tasks = []; this._push(); return; }
    const settings = loadSettings();
    const todoPath = settings.todoPath || path.join(root, 'TODO.md');
    this._lastKnownMtime = this._readTodoMtime(todoPath); // keep mtime in sync after any refresh
    this._tasks = parseTodo(todoPath);
    this._push();
  }

  private _syncHooks(prev: AutodevSettings, next: AutodevSettings, root: string): void {
    const wasEnabled = prev.hooksEnabled;
    const isEnabled  = next.hooksEnabled;

    if (!isEnabled) {
      // Uninstall from both scopes to clean up (global may have been set by old versions)
      if (wasEnabled || areHooksInstalled('project', root)) { uninstallHooks('project', root); }
      if (areHooksInstalled('global', root))                { uninstallHooks('global', root); }
    } else {
      // Always project scope — also migrate away from global if it was set before
      if (areHooksInstalled('global', root)) { uninstallHooks('global', root); }
      installHooks('project', root);
    }

    // OpenCode hooks — install/uninstall plugin file.
    // Also auto-install when switching to an opencode provider while hooksEnabled is true,
    // without requiring the user to manually tick the separate checkbox.
    const wasOcEnabled = prev.openCodeHooksEnabled;
    const isOcEnabled  = next.openCodeHooksEnabled;
    const isOpenCodeProvider = next.provider === 'opencode-cli' || next.provider === 'opencode-sdk';
    if (!isOcEnabled && !isOpenCodeProvider) {
      if (wasOcEnabled || isOpenCodeHooksInstalled(root)) { uninstallOpenCodeHooks(root); }
    } else if (isOcEnabled || (isOpenCodeProvider && next.hooksEnabled)) {
      installOpenCodeHooks(root);
    }

    // OpenCode cache — apply/remove setCacheKey from opencode.json when toggled
    if (prev.opencodeCacheEnabled !== next.opencodeCacheEnabled) {
      try { ConfigManager.applyOpenCodeCacheSettings(root, next.opencodeCacheEnabled); }
      catch { /* non-fatal */ }
    }

    // OpenCode timeouts — apply to opencode.json when changed
    if (prev.opencodeTimeout !== next.opencodeTimeout || prev.opencodeChunkTimeout !== next.opencodeChunkTimeout) {
      try { ConfigManager.applyOpenCodeTimeoutSettings(root, next.opencodeTimeout ?? 0, next.opencodeChunkTimeout ?? 0); }
      catch { /* non-fatal */ }
    }
  }

  /**
   * Sync MCP servers from `.autodev/settings.json` into every per-project
   * provider config (.mcp.json, .claude/settings.local.json, opencode.json,
   * .vscode/mcp.json) and re-push the webview state. Used by every MCP
   * write path (custom JSON, Jira form, Email form, remove).
   */
  private _syncAndPushMcp(): void {
    void this._syncAndPushMcpAsync();
  }

  private async _syncAndPushMcpAsync(): Promise<boolean> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    let ok = true;
    let failure: string | null = null;
    if (root) {
      try { await injectMemoryTokenFromSecret(this._context, root); }
      catch (err) {
        ok = false;
        failure = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`AutoDev: MCP sync failed: ${failure}`);
      }
      try {
        const names = syncWorkspaceMcp(root);
        if (this._announceMcpSave && ok) { this._mcpSaveNotice = mcpSavedNotice(names.length); }
      } catch (err) {
        ok = false;
        failure = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`AutoDev: MCP sync failed: ${failure}`);
      }
      // A push re-renders the Tools tab. Keep the error on that payload so the
      // re-render does not wipe it back to a blank "Saving…" line, and do not
      // announce a save that failed.
      if (!ok) {
        this._mcpSaveNotice = null;
        this._mcpSaveError = failure;
      } else {
        this._mcpSaveError = null;
      }
      this._announceMcpSave = false;
      protectCredentialCopies(root);
    } else {
      this._announceMcpSave = false;
      ok = false;
    }
    invalidateMcpInstallCache();
    this._push();
    if (failure) {
      this._view?.webview.postMessage({ command: 'mcpFieldError', error: failure });
    }
    void this.refreshConnections();
    this._refreshMcpInstall(); // re-probe in background, push when done
    return ok;
  }

  /**
   * Probe MCP runner/package install state in the background. Spawning
   * `where`/`which` + `npm ls -g` + `uv tool list` for every default server is
   * slow on cold start, so we never block _push() on it. Once probes settle,
   * we re-push so the badges update.
   */
  private _refreshMcpInstall(): void {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const userMcp = root ? loadProjectUserMcp(root) : {};
    // Catalog specs are ours. Workspace entries are included only as an
    // allow-listed runner plus a validated package name — never the raw
    // command/args from .mcp.json.
    const targets = [
      ...DEFAULT_MCP_SERVERS.map(s => ({ command: s.command, args: s.args })),
      ...projectProbeTargets(userMcp),
    ];
    refreshMcpInstall(targets).then(() => this._push()).catch(() => { /* ignore */ });
  }

  private _refreshOpenCodeSessions(): void {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { return; }
    listOpenCodeSessions(root).then(sessions => {
      this._ocSessionsCache = sessions;
      this._push();
    }).catch(() => { /* ignore, keep stale cache */ });
  }

  /**
   * Probe for cozempic in the background. Previously this ran a synchronous
   * login-shell (`execSync … -lc`) directly inside _push() on the extension-host
   * thread, freezing VS Code on first sidebar render for users with a heavy
   * shell profile. Now it's async + memoized; _push() reads the cached value and
   * we re-push once the probe settles.
   */
  private _refreshCozempic(): void {
    // Opt-in only: cozempic is an optional external tool. Unless the workspace
    // explicitly enables `cozempicAutoInit` (default false), don't probe for it
    // (and the install banner stays hidden — see _push).
    if (loadSettings().cozempicAutoInit !== true) { return; }
    if (this._cozempicInstalled !== null) { return; }
    // VS Code's process doesn't inherit the user's full shell PATH (e.g. ~/.local/bin
    // where pip/pipx installs cozempic). Use a login shell so profile files are sourced.
    const shell = process.env.SHELL || 'bash';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { exec } = require('child_process') as typeof import('child_process');
    exec(`${shell} -lc "cozempic --version"`, { timeout: 8000 }, (err: unknown) => {
      this._cozempicInstalled = !err;
      this._push();
    });
  }

  /**
   * Step-0 provider readiness. The primary dependency of this whole extension is
   * an agent CLI on PATH — but the provider list used to hard-code every CLI as
   * installed, so a first-timer picks "Claude", presses Start, and nothing
   * happens (the spawn fails in a terminal/output channel they never open).
   * Probe the selected provider's binary in the background (login shell, like the
   * cozempic probe) and re-push so the dropdown, the Tasks banner and the gated
   * Start button reflect the real state.
   */
  private _probeSelectedProvider(): void {
    const meta = PROVIDER_META[this._selectedProvider];
    if (!meta) { return; }
    const bin = meta.bin;
    if (Object.prototype.hasOwnProperty.call(this._binInstalled, bin)) { return; } // cached

    // First pass: resolve the executable on disk directly (fast, no shell).
    // This is the cross-platform path — on Windows it finds `claude.exe`/
    // `claude.cmd` under %USERPROFILE%\.local\bin and npm-global locations,
    // honoring PATHEXT and splitting PATH on ';'. On Unix it finds
    // ~/.local/bin/claude, /usr/local/bin, etc. See binDetect.ts.
    const resolved = detectBinPath(bin, {
      platform: process.platform,
      env: process.env,
      homedir: os.homedir(),
      fileExists: (p: string) => { try { return fs.existsSync(p); } catch { return false; } },
    });
    if (resolved) {
      this._binInstalled[bin] = true;
      this._binPath[bin] = resolved;
      this._push();
      return;
    }

    // Second pass: shell probe, for installs that live only on a PATH dir we
    // don't enumerate (e.g. a custom prefix, or a shim on the login-shell PATH).
    // Platform-aware: `where` on Windows (cmd builtin), `command -v` in a login
    // shell on Unix (so profile files that add ~/.local/bin are sourced).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { exec } = require('child_process') as typeof import('child_process');
    const cmd = process.platform === 'win32'
      ? `where ${bin}`
      : `${process.env.SHELL || 'bash'} -lc "command -v ${bin}"`;
    exec(cmd, { timeout: 8000, windowsHide: true }, (err: unknown, stdout: string) => {
      const line = String(stdout || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
      this._binInstalled[bin] = !err && !!line;
      if (this._binInstalled[bin] && line && path.isAbsolute(line)) { this._binPath[bin] = line; }
      this._push();
    });
  }

  /**
   * Loop-bar text for an MCP-only folder that is actually bound. The webview
   * shows it only while the loop is idle; a running loop keeps its own status.
   */
  private _mcpStatusLine(settings: AutodevSettings): string {
    if (this._office?.viaMcp && this._office.statusHint) { return this._office.statusHint; }
    // A resolved office card is the authority: not via MCP (a loop runs here or
    // elsewhere, or the agent was removed) means no MCP line.
    if (this._office) { return ''; }
    if (settings.mcpOnly !== true) { return ''; }
    if (!settings.wsUrl && !settings.webhookSlug) { return ''; }
    return mcpOnlyStatusLine(mcpCharacterName({
      sessionName: settings.sessionName,
      agentSlug: settings.webhookSlug,
    }));
  }

  private _push(): void {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const sessionId = root ? (getSessionId(root, this._selectedProvider) ?? null) : null;
    const availableSessions: Array<{id: string; mtime: number; name: string | null}> = (() => {
      if (!root) { return []; }
      if (this._selectedProvider === 'claude-cli') {
        return listClaudeSessions(root).slice(0, 20).map(s => ({
          id: s.id, mtime: s.mtime, name: getSessionName(root, s.id) ?? null,
        }));
      }
      if (this._selectedProvider === 'opencode-cli') {
        return this._ocSessionsCache.map(s => ({
          id: s.id, mtime: s.mtime, name: getSessionName(root, s.id) ?? null,
        }));
      }
      // For copilot-cli, opencode-sdk, copilot-sdk: show current session only (no enumeration)
      if (sessionId) {
        return [{ id: sessionId, mtime: 0, name: getSessionName(root, sessionId) ?? null }];
      }
      return [];
    })();
    const settings = loadSettings();
    // mcpServers are sourced from <root>/.mcp.json (the official MCP file),
    // NOT .autodev/settings.json. The settings file no longer carries them.
    const userMcp = root ? loadProjectUserMcp(root) : {};
    // Bearer keys stay in the extension; the webview gets a mask (secretMasking.ts).
    settings.mcpServers = maskMcpForWebview(userMcp);
    const mcpInstall: Record<string, { status: string; runner: string; pkg?: string; canInstall: boolean }> = {};
    const fillInstall = (name: string, spec: { command: string; args: string[] } | null): void => {
      if (!spec) {
        mcpInstall[name] = { status: 'unknown', runner: '', canInstall: false };
        return;
      }
      // Cache read only — getMcpInstallSnapshot never spawns. The spec is the
      // catalog entry or the reconstructed probe target, not project argv.
      const info = getMcpInstallSnapshot({ command: spec.command, args: spec.args });
      if (info.pkg && !isSafeNpmPackageName(info.pkg)) {
        mcpInstall[name] = { status: 'unknown', runner: info.runner, canInstall: false };
        return;
      }
      mcpInstall[name] = {
        status: info.status,
        runner: info.runner,
        ...(info.pkg ? { pkg: info.pkg } : {}),
        canInstall: !!installCommandFor(info) || (info.status === 'missing-runner' && (info.runner === 'npx' || info.runner === 'node' || info.runner === 'npm')),
      };
    };
    for (const s of DEFAULT_MCP_SERVERS) {
      fillInstall(s.name, { command: s.command, args: s.args });
    }
    for (const [name, entry] of Object.entries(userMcp)) {
      if (DEFAULT_MCP_SERVERS.some(s => s.name === name)) { continue; }
      fillInstall(name, safeProjectProbeTarget(entry));
    }
    this._view?.webview.postMessage({
      command: 'update',
      selectedProvider: this._selectedProvider,
      fallbackProvider: this._fallbackProvider,
      fallbackProviderEnabled: this._fallbackProviderEnabled,
      providers: (Object.entries(PROVIDERS) as [ProviderId, ProviderConfig][]).map(([id, cfg]) => {
        const ext = !cfg.isCli && !!vscode.extensions.getExtension(cfg.extensionId);
        const bin = PROVIDER_META[id]?.bin;
        // ready: true | false (probed & missing) | null (not yet probed → don't
        // flag). Only the currently-selected provider's bin is probed, so other
        // CLIs stay unmarked until selected.
        const ready: boolean | null = cfg.isCli
          ? (bin && Object.prototype.hasOwnProperty.call(this._binInstalled, bin) ? this._binInstalled[bin] : null)
          : ext;
        return { id, label: cfg.label, isCli: !!cfg.isCli, installed: cfg.isCli ? true : ext, ready };
      }),
      selectedProviderReady: (() => {
        const meta = PROVIDER_META[this._selectedProvider];
        if (!meta) { return null; }
        const known = Object.prototype.hasOwnProperty.call(this._binInstalled, meta.bin);
        return {
          id: this._selectedProvider,
          label: PROVIDERS[this._selectedProvider]?.label ?? this._selectedProvider,
          installed: known ? this._binInstalled[meta.bin] : null, // true | false | null(pending)
          installCmd: meta.install,
          authCmd: meta.auth,
          docs: meta.docs,
        };
      })(),
      hasWorkspace: !!root,
      tasks: this._tasks.map(t => ({ text: t.text, status: t.status, completedDate: t.completedDate, line: t.line })),
      loopState: this._loopState,
      loopTask: this._loopTask,
      // MCP-only folder: the loop bar says who is connected, and its button
      // is "Start loop". A running loop ignores this and shows its own state.
      mcpStatusLine: this._mcpStatusLine(settings),
      claudeActivity: this._claudeActivity,
      // The office key and invite URL stay in the extension: masked, plus "is set" flags.
      settings: maskSettingsForWebview(settings),
      // Includes a row for a saved id that is no longer in the current family.
      claudeModelOptions: claudeModelOptions(settings.claudeModel),
      secretsSet: settingsSecretFlags(settings),
      sessionId,
      sessionName: (root && sessionId) ? (getSessionName(root, sessionId) ?? null) : null,
      availableSessions,
      resumeAt: taskLoopRunner.resumeAt?.getTime() ?? null,
      profiles: getBuiltinProfiles(),
      // Banner shows only when this is exactly false. Gate on the opt-in flag:
      // when cozempicAutoInit is off (default) push `true` so the install banner
      // stays hidden and we never nudge users toward the optional tool.
      cozempicInstalled: settings.cozempicAutoInit === true ? (this._cozempicInstalled ?? false) : true,
      hooksInstalled: root ? areHooksInstalled('project', root) : false,
      openCodeHooksInstalled: root ? isOpenCodeHooksInstalled(root) : false,
      mcpDefaults: DEFAULT_MCP_SERVERS.map(s => ({ name: s.name, command: s.command, args: s.args })),
      disabledBuiltinMcp: settings.disabledBuiltinMcp ?? [],
      mcpSaveNotice: this._mcpSaveNotice,
      mcpSaveError: this._mcpSaveError,
      mcpInstall,
      profileSections: PROFILE_SECTIONS.map(s => ({ id: s.id, label: s.label })),
      enabledProfileSections: settings.enabledProfileSections ?? [],
      customProfileRefs: settings.customProfileRefs ?? [],
    });
  }
}

// ---------------------------------------------------------------------------
// HTML for the sidebar webview — assembled from composable panel modules
// ---------------------------------------------------------------------------

function buildHtml(webview: vscode.Webview): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AutoDev</title>
<style nonce="${nonce}">${sidebarCss}${mcpConfigCss}${connectionCardsCss}</style>
</head>
<body>
<div id="sidebarLoader" class="sidebar-loader"></div>
<div class="provider-row">
  <span class="provider-label">Provider:</span>
  <select class="provider-select" id="providerSelect"></select>
</div>
<div class="fallback-row" id="fallbackRow">
  <input type="checkbox" id="fallbackCheck">
  <label for="fallbackCheck" style="white-space:nowrap">If rate-limited, switch to:</label>
  <select class="provider-select" id="fallbackSelect"></select>
</div>
<div class="model-row" id="claudeModelRow" style="display:none">
  <span class="provider-label">Model:</span>
  <select class="model-select" id="claudeModelSelect"></select>
</div>
<div class="model-row" id="modelRow" style="display:none">
  <span class="provider-label">Model:</span>
  <select class="model-select" id="modelSelect"></select>
</div>
<div class="model-row" id="opencodeModelRow" style="display:none">
  <span class="provider-label">Model:</span>
  <input class="model-search" id="opencodeModelInput" list="ocModelDatalist" placeholder="Search model…" autocomplete="off">
  <datalist id="ocModelDatalist"></datalist>
</div>
<div class="resume-row" id="opencodeCacheRow" style="display:none">
  <input type="checkbox" id="opencodeCacheCheck">
  <label for="opencodeCacheCheck">Enable model caching</label>
</div>
<div class="model-row" id="opencodeTimeoutRow" style="display:none">
  <span class="provider-label">Timeout (ms):</span>
  <input type="number" id="opencodeTimeoutInput" min="0" step="60000" style="flex:1;min-width:55px;max-width:90px" placeholder="300000">
  <span class="provider-label" style="margin-left:2px">Chunk (ms):</span>
  <input type="number" id="opencodeChunkTimeoutInput" min="0" step="10000" style="flex:1;min-width:55px;max-width:90px" placeholder="60000">
</div>
<div class="resume-row" id="resumeRow" style="display:none">
  <input type="checkbox" id="resumeCheck">
  <label for="resumeCheck">Resume session</label>
</div>
<button class="periodic-toggle" id="periodicToggleBtn" style="display:none" onclick="togglePeriodic()">
  <em class="periodic-toggle-arrow" id="periodicArrow">&#9660;</em> Periodic &amp; schedule
</button>
<div id="periodicSection" style="display:none">
<div class="model-row" id="resetSessionRow" style="display:none">
  <span class="provider-label">Reset session:</span>
  <select id="resetSessionSelect" style="flex:1;min-width:0">
    <option value="0">No reset</option>
    <option value="5">Every 5 tasks</option>
    <option value="10">Every 10 tasks</option>
    <option value="20">Every 20 tasks</option>
    <option value="custom">Custom&hellip;</option>
  </select>
  <input type="number" id="resetSessionCustom" min="1" max="999" style="width:55px;display:none" placeholder="N">
</div>
<div class="model-row" id="profileEveryRow" style="display:none">
  <span class="provider-label">Re-send profile:</span>
  <select id="profileEverySelect" style="flex:1;min-width:0">
    <option value="0">First task only</option>
    <option value="5">Every 5 tasks</option>
    <option value="10">Every 10 tasks</option>
    <option value="20">Every 20 tasks</option>
    <option value="custom">Custom&hellip;</option>
  </select>
  <input type="number" id="profileEveryCustom" min="1" max="999" style="width:55px;display:none" placeholder="N">
</div>
${PERIODIC_ACTIONS.map(a => `
<div class="model-row" id="periodicRow-${a.id}" style="display:none">
  <span class="provider-label">${a.icon} ${a.label}:</span>
  <select id="periodicSel-${a.id}" style="flex:1;min-width:0">
    <option value="0">Disabled</option>
    <option value="5">Every 5 tasks</option>
    <option value="10">Every 10 tasks</option>
    <option value="20">Every 20 tasks</option>
    <option value="custom">Custom&hellip;</option>
  </select>
  <input type="number" id="periodicCustom-${a.id}" min="1" max="999" style="width:55px;display:none" placeholder="N">
</div>`).join('')}
</div>
<div class="session-id-row" id="sessionIdRow" style="display:none">
  <span class="session-id-dot"></span>
  <span style="flex-shrink:0">Session:</span>
  <select id="sessionSelect" style="flex:1;min-width:0;font-size:11px" title="Select an existing session or start a new one">
    <option value="">⊕ New session</option>
  </select>
  <button class="new-session-btn" id="compactBtn" aria-label="Compact session" title="Run /compact on current session to summarise history">&#x1F5DC; Compact</button>
  <button class="new-session-btn" id="archiveTodoBtn" aria-label="Archive completed tasks" title="Move completed [x] tasks from TODO.md to DONE.md">&#x1F4E6; Archive</button>
  <button class="new-session-btn" id="renameSessionBtn" aria-label="Rename session" title="Set a display name for this session">&#x270F;</button>
</div>
<div class="model-row" id="renameRow" style="display:none;gap:4px">
  <input type="text" id="renameInput" placeholder="Session name…" style="flex:1;min-width:0">
  <button class="new-session-btn" id="renameSaveBtn">Save</button>
  <button class="new-session-btn" id="renameCancelBtn">&#x2715;</button>
</div>
${officeCardHtml}
<div class="loop-bar">
  <span class="loop-status" id="loopStatus">&#9711; Idle</span>
  <button class="loop-btn" id="loopBtn">&#9654; Start</button>
</div>
<div class="tab-bar">
  <button class="tab-btn active" id="tabTasks">Tasks</button>
  <button class="tab-btn" id="tabMcp" title="MCP servers — Jira, email, and other tools your agent can use">Tools</button>
  <button class="tab-btn" id="tabProfile">Profile</button>
  <button class="tab-btn" id="tabSettings">Settings</button>
</div>
${tasksPanelHtml}
${mcpConfigHtml}
${profilePanelHtml}
${settingsPanelHtml}
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
let state = {selectedProvider:'claude-cli',fallbackProvider:'opencode-cli',fallbackProviderEnabled:false,providers:[],tasks:[],loopState:'idle',loopTask:null,settings:{}};
let activeTab = 'tasks';
let _pendingResume = null;

function showTab(tab) {
  activeTab = tab;
  document.getElementById('tabTasks').className    = 'tab-btn' + (tab==='tasks'?' active':'');
  document.getElementById('tabMcp').className      = 'tab-btn' + (tab==='mcp'?' active':'');
  document.getElementById('tabProfile').className  = 'tab-btn' + (tab==='profile'?' active':'');
  document.getElementById('tabSettings').className = 'tab-btn' + (tab==='settings'?' active':'');
  document.getElementById('panelTasks').style.display    = tab==='tasks'?'':'none';
  document.getElementById('panelMcp').style.display      = tab==='mcp'?'':'none';
  document.getElementById('panelProfile').style.display  = tab==='profile'?'':'none';
  document.getElementById('panelSettings').style.display = tab==='settings'?'':'none';
  if(tab==='settings'){populateSettings(state.settings||{});}
  if(tab==='mcp'){populateMcp(state.settings||{}, state.mcpDefaults||[]);}
  if(tab==='profile'){renderProfileSections(state.profileSections||[], state.enabledProfileSections||[], state.customProfileRefs||[]);}
}

function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}

// Persistent open/closed state for the periodic section.
// Starts CLOSED — a first-timer should see provider + Start, not a wall of
// per-N-tasks scheduling rows. Power users open it once with the header button.
var _periodicOpen = false;

function togglePeriodic(){
  _periodicOpen = !_periodicOpen;
  var section=document.getElementById('periodicSection');
  var arrow=document.getElementById('periodicArrow');
  if(section){section.style.display=_periodicOpen?'':'none';}
  if(arrow){arrow.innerHTML=_periodicOpen?'&#9660;':'&#9654;';}
}

function statusIcon(s){
  if(s==='done') return '<span style="color:var(--vscode-testing-iconPassed,#388a34)">&#10003;</span>';
  if(s==='in-progress') return '<span class="pulse" style="color:var(--vscode-statusBarItem-warningBackground,#e8ae00)">&#9681;</span>';
  return '<span style="opacity:.4">&#9675;</span>';
}

function buildProviderOptions(providers, selectedId) {
  return providers.map(function(p) {
    // ready===false means we probed and the CLI/extension is missing. CLIs stay
    // selectable (so the user can pick one and get the install banner); only a
    // missing *extension* provider is disabled.
    var missing = p.ready === false;
    var label = esc(p.label) + (missing ? ' \u2717 not installed' : '');
    var dis = (!p.isCli && !p.installed) ? ' disabled' : '';
    var sel = p.id === selectedId ? ' selected' : '';
    return '<option value="' + esc(p.id) + '"' + dis + sel + '>' + label + '</option>';
  }).join('');
}

function renderProviders(){
  var sel=document.getElementById('providerSelect');
  sel.innerHTML=buildProviderOptions(state.providers, state.selectedProvider);
  sel.onchange=function(){vscode.postMessage({command:'setProvider',provider:sel.value});};

  var fallbackCheck=document.getElementById('fallbackCheck');
  var fallbackSel=document.getElementById('fallbackSelect');
  var enabled=!!(state.fallbackProviderEnabled);
  fallbackCheck.checked=enabled;
  fallbackSel.disabled=!enabled;
  fallbackSel.innerHTML=buildProviderOptions(state.providers, state.fallbackProvider||'');
  fallbackCheck.onchange=function(){
    vscode.postMessage({command:'setFallbackProviderEnabled',enabled:fallbackCheck.checked});
    fallbackSel.disabled=!fallbackCheck.checked;
  };
  fallbackSel.onchange=function(){
    vscode.postMessage({command:'setFallbackProvider',provider:fallbackSel.value});
  };

  var isCli=state.providers.find(function(p){return p.id===state.selectedProvider;})?.isCli;
  var resumeRow=document.getElementById('resumeRow');
  resumeRow.style.display=isCli?'flex':'none';
  var resumeCheck=document.getElementById('resumeCheck');
  var resumeOn=!!(state.settings&&state.settings.resumeSession);
  resumeCheck.checked=resumeOn;
  resumeCheck.onchange=function(){
    _pendingResume=resumeCheck.checked;
    if(resetSessRow){resetSessRow.style.display=(isCli&&resumeCheck.checked)?'flex':'none';}
    vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{resumeSession:resumeCheck.checked})});
  };
  var newSessBtn=document.getElementById('newSessionBtn');
  if(newSessBtn){newSessBtn.onclick=function(){vscode.postMessage({command:'newSession'});};}
  var resetSessRow=document.getElementById('resetSessionRow');
  var resetSel=document.getElementById('resetSessionSelect');
  var resetCustom=document.getElementById('resetSessionCustom');
  if(resetSessRow){resetSessRow.style.display=(isCli&&resumeOn)?'flex':'none';}
  if(resetSel&&resetCustom){
    var curReset=(state.settings&&state.settings.resetSessionEveryNTurns)||0;
    var knownVals=['0','5','10','20'];
    if(knownVals.indexOf(String(curReset))!==-1){resetSel.value=String(curReset);resetCustom.style.display='none';}
    else{resetSel.value='custom';resetCustom.style.display='';resetCustom.value=String(curReset);}
    resetSel.onchange=function(){
      if(resetSel.value==='custom'){resetCustom.style.display='';}
      else{resetCustom.style.display='none';var v=parseInt(resetSel.value,10)||0;vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{resetSessionEveryNTurns:v})});}
    };
    resetCustom.onchange=function(){
      var v=parseInt(resetCustom.value,10)||0;
      vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{resetSessionEveryNTurns:v})});
    };
  }
  var profileEveryRow=document.getElementById('profileEveryRow');
  var profileEverySel=document.getElementById('profileEverySelect');
  var profileEveryCustom=document.getElementById('profileEveryCustom');
  if(profileEveryRow){profileEveryRow.style.display=isCli?'flex':'none';}
  if(profileEverySel&&profileEveryCustom){
    var curPe=(state.settings&&state.settings.profileEveryNTasks)||0;
    var peVals=['0','5','10','20'];
    if(peVals.indexOf(String(curPe))!==-1){profileEverySel.value=String(curPe);profileEveryCustom.style.display='none';}
    else{profileEverySel.value='custom';profileEveryCustom.style.display='';profileEveryCustom.value=String(curPe);}
    profileEverySel.onchange=function(){
      if(profileEverySel.value==='custom'){profileEveryCustom.style.display='';}
      else{profileEveryCustom.style.display='none';var v=parseInt(profileEverySel.value,10)||0;vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{profileEveryNTasks:v})});}
    };
    profileEveryCustom.onchange=function(){
      var v=parseInt(profileEveryCustom.value,10)||0;
      vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{profileEveryNTasks:v})});
    };
  }
  var skillEveryRow=document.getElementById('skillEveryRow');
  var skillEverySel=document.getElementById('skillEverySelect');
  var skillEveryCustom=document.getElementById('skillEveryCustom');
  if(skillEveryRow){skillEveryRow.style.display=isCli?'flex':'none';}
  if(skillEverySel&&skillEveryCustom){
    var curSk=(state.settings&&state.settings.skillEveryNTasks)||0;
    var skVals=['0','5','10','20'];
    if(skVals.indexOf(String(curSk))!==-1){skillEverySel.value=String(curSk);skillEveryCustom.style.display='none';}
    else{skillEverySel.value='custom';skillEveryCustom.style.display='';skillEveryCustom.value=String(curSk);}
    skillEverySel.onchange=function(){
      if(skillEverySel.value==='custom'){skillEveryCustom.style.display='';}
      else{skillEveryCustom.style.display='none';var v=parseInt(skillEverySel.value,10)||0;vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{skillEveryNTasks:v})});}
    };
    skillEveryCustom.onchange=function(){
      var v=parseInt(skillEveryCustom.value,10)||0;
      vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{skillEveryNTasks:v})});
    };
  }
  // --- Periodic action rows (skill / memory / summary / ...) ---------------
  ${PERIODIC_ACTIONS.map(a => `(function(){
    var row=document.getElementById('periodicRow-${a.id}');
    var sel=document.getElementById('periodicSel-${a.id}');
    var cust=document.getElementById('periodicCustom-${a.id}');
    if(row){row.style.display=isCli?'flex':'none';}
    if(sel&&cust){
      var cur=(state.settings&&state.settings.${a.settingKey})||0;
      var preset=['0','5','10','20'];
      if(preset.indexOf(String(cur))!==-1){sel.value=String(cur);cust.style.display='none';}
      else{sel.value='custom';cust.style.display='';cust.value=String(cur);}
      sel.onchange=function(){
        if(sel.value==='custom'){cust.style.display='';}
        else{cust.style.display='none';var v=parseInt(sel.value,10)||0;vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{${a.settingKey}:v})});}
      };
      cust.onchange=function(){
        var v=parseInt(cust.value,10)||0;
        vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{${a.settingKey}:v})});
      };
    }
  })();`).join('\n  ')}
  // Show periodic toggle button when this provider supports CLI actions
  var periodicToggleBtn=document.getElementById('periodicToggleBtn');
  if(periodicToggleBtn){periodicToggleBtn.style.display=isCli?'':'none';}
  var periodicSection=document.getElementById('periodicSection');
  var periodicArrow=document.getElementById('periodicArrow');
  if(isCli){
    if(periodicSection){periodicSection.style.display=_periodicOpen?'':'none';}
    if(periodicArrow){periodicArrow.innerHTML=_periodicOpen?'&#9660;':'&#9654;';}
  } else {
    if(periodicSection){periodicSection.style.display='none';}
    if(periodicArrow){periodicArrow.innerHTML='&#9654;';}
  }
  var sidRow=document.getElementById('sessionIdRow');
  var sessionSelect=document.getElementById('sessionSelect');
  sidRow.style.display=isCli&&resumeOn?'flex':'none';
  if(sessionSelect){
    // Build options: "New session" + one per available session (newest first)
    var sessions=state.availableSessions||[];
    var noSel=!state.sessionId;
    var opts='<option value=""'+(noSel?' selected':'')+'>⊕ New session</option>';
    sessions.forEach(function(s){
      var d=new Date(s.mtime);
      var dateStr=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
      var shortId=s.id.length>12?s.id.slice(0,12)+'…':s.id;
      var label=s.name?s.name+' ('+shortId+')':shortId+' · '+dateStr;
      var sel=s.id===state.sessionId?' selected':'';
      opts+='<option value="'+esc(s.id)+'"'+sel+'>'+esc(label)+'</option>';
    });
    // If current session ID is not in the list (e.g. from another provider dir),
    // append it so the dropdown reflects the saved state correctly.
    if(state.sessionId&&!sessions.find(function(s){return s.id===state.sessionId;})){
      var fallbackLabel=state.sessionName||state.sessionId;
      opts+='<option value="'+esc(state.sessionId)+'" selected>'+esc(fallbackLabel)+'</option>';
    }
    sessionSelect.innerHTML=opts;
    sessionSelect.onchange=function(){
      var val=sessionSelect.value;
      if(val===''){
        vscode.postMessage({command:'newSession'});
      } else {
        vscode.postMessage({command:'selectSession',sessionId:val});
      }
    };
    sessionSelect.title=state.sessionId||'No active session';
  }
  var compactBtn=document.getElementById('compactBtn');
  if(compactBtn){compactBtn.onclick=function(){vscode.postMessage({command:'compactSession'});};}
  var archiveTodoBtn=document.getElementById('archiveTodoBtn');
  if(archiveTodoBtn){archiveTodoBtn.onclick=function(){vscode.postMessage({command:'archiveTodo'});};}
  var renameSessionBtn=document.getElementById('renameSessionBtn');
  var renameRow=document.getElementById('renameRow');
  var renameInput=document.getElementById('renameInput');
  var renameSaveBtn=document.getElementById('renameSaveBtn');
  var renameCancelBtn=document.getElementById('renameCancelBtn');
  if(renameSessionBtn&&renameRow){
    renameSessionBtn.onclick=function(){
      renameRow.style.display='flex';
      if(renameInput){renameInput.value=state.sessionName||'';renameInput.focus();}
    };
  }
  if(renameCancelBtn&&renameRow){renameCancelBtn.onclick=function(){renameRow.style.display='none';};}
  if(renameSaveBtn&&renameInput&&renameRow){
    renameSaveBtn.onclick=function(){
      var n=renameInput.value.trim();
      vscode.postMessage({command:'renameSession',name:n});
      renameRow.style.display='none';
    };
    renameInput.onkeydown=function(e){if(e.key==='Enter'){renameSaveBtn.click();}if(e.key==='Escape'){renameCancelBtn.click();}};
  }

  var claudeModelRow=document.getElementById('claudeModelRow');
  var claudeModelSel=document.getElementById('claudeModelSelect');
  var isClaude=state.selectedProvider==='claude-cli'||state.selectedProvider==='claude-tui';
  if(claudeModelRow) claudeModelRow.style.display=isClaude?'flex':'none';
  if(isClaude&&claudeModelSel){
    // Rows come from the extension host (src/claudeModels.ts), including a
    // saved legacy id. Build options with DOM APIs: the saved id is user data.
    var claudeOpts=Array.isArray(state.claudeModelOptions)?state.claudeModelOptions:[];
    if(!claudeOpts.length){ claudeOpts=[{id:'',label:'Default'}]; }
    var curClaude=(state.settings&&typeof state.settings.claudeModel==='string')?state.settings.claudeModel:'';
    claudeModelSel.replaceChildren();
    var sawCur=curClaude==='';
    for(var ci=0;ci<claudeOpts.length;ci++){
      var cm=claudeOpts[ci];
      if(!cm||typeof cm.id!=='string'){ continue; }
      var copt=document.createElement('option');
      copt.value=cm.id;
      copt.textContent=typeof cm.label==='string'?cm.label:cm.id;
      if(cm.id===curClaude){ copt.selected=true; sawCur=true; }
      claudeModelSel.appendChild(copt);
    }
    if(!sawCur){
      var savedOpt=document.createElement('option');
      savedOpt.value=curClaude;
      savedOpt.textContent=curClaude+' (saved)';
      savedOpt.selected=true;
      claudeModelSel.appendChild(savedOpt);
    }
    claudeModelSel.onchange=function(){
      vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{claudeModel:claudeModelSel.value})});
    };
  }

  var modelRow=document.getElementById('modelRow');
  var modelSel=document.getElementById('modelSelect');
  var isCopilot=state.selectedProvider==='copilot-cli';
  modelRow.style.display=isCopilot?'flex':'none';

  var ocModelRow=document.getElementById('opencodeModelRow');
  var ocModelInp=document.getElementById('opencodeModelInput');
  var isOpenCode=state.selectedProvider==='opencode-cli'||state.selectedProvider==='opencode-sdk';
  ocModelRow.style.display=isOpenCode?'flex':'none';
  if(isOpenCode&&ocModelInp&&!ocModelInp.dataset.loaded){
    ocModelInp.dataset.loaded='1';
    vscode.postMessage({command:'getOpenCodeModels'});
  }
  if(isOpenCode&&ocModelInp&&ocModelInp.dataset.loaded==='ready'){
    var curOc=(state.settings&&state.settings.opencodeModel)||'';
    if(document.activeElement!==ocModelInp&&ocModelInp.value!==curOc){ocModelInp.value=curOc;}
    ocModelInp.onchange=function(){
      vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{opencodeModel:ocModelInp.value})});
    };
  }

  var ocCacheRow=document.getElementById('opencodeCacheRow');
  var ocCacheCheck=document.getElementById('opencodeCacheCheck');
  if(ocCacheRow){ocCacheRow.style.display=isOpenCode?'flex':'none';}
  if(isOpenCode&&ocCacheCheck){
    var cacheEnabled=!!(state.settings&&state.settings.opencodeCacheEnabled);
    if(ocCacheCheck.checked!==cacheEnabled){ocCacheCheck.checked=cacheEnabled;}
    ocCacheCheck.onchange=function(){
      vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{opencodeCacheEnabled:ocCacheCheck.checked})});
    };
  }

  var ocTimeoutRow=document.getElementById('opencodeTimeoutRow');
  var ocTimeoutInp=document.getElementById('opencodeTimeoutInput');
  var ocChunkInp=document.getElementById('opencodeChunkTimeoutInput');
  if(ocTimeoutRow){ocTimeoutRow.style.display=isOpenCode?'flex':'none';}
  if(isOpenCode&&ocTimeoutInp&&ocChunkInp){
    var curTimeout=(state.settings&&state.settings.opencodeTimeout)||0;
    var curChunk=(state.settings&&state.settings.opencodeChunkTimeout)||0;
    if(document.activeElement!==ocTimeoutInp){ocTimeoutInp.value=curTimeout>0?String(curTimeout):'';}
    if(document.activeElement!==ocChunkInp){ocChunkInp.value=curChunk>0?String(curChunk):'';}
    ocTimeoutInp.onchange=function(){
      var v=parseInt(ocTimeoutInp.value)||0;
      vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{opencodeTimeout:v})});
    };
    ocChunkInp.onchange=function(){
      var v=parseInt(ocChunkInp.value)||0;
      vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{opencodeChunkTimeout:v})});
    };
  }
  if(isCopilot&&modelSel){
    // Copilot CLI ids are GitHub's spelling (dots: claude-opus-4.7), not
    // Claude Code ids (hyphens: claude-opus-4-8). Left as-is: the current
    // Copilot id list was not verified for this change.
    var MODELS=[
      {v:'',l:'Default model'},
      {v:'claude-haiku-4.5',l:'Claude Haiku 4.5'},
      {v:'claude-sonnet-4.5',l:'Claude Sonnet 4.5'},
      {v:'claude-sonnet-4.6',l:'Claude Sonnet 4.6'},
      {v:'claude-opus-4.5',l:'Claude Opus 4.5'},
      {v:'claude-opus-4.6',l:'Claude Opus 4.6'},
      {v:'claude-opus-4.7',l:'Claude Opus 4.7'},
      {v:'gpt-4.1',l:'GPT-4.1'},
      {v:'gpt-5-mini',l:'GPT-5 mini'},
      {v:'gpt-5.2',l:'GPT-5.2'},
      {v:'gpt-5.2-codex',l:'GPT-5.2-Codex'},
      {v:'gpt-5.3-codex',l:'GPT-5.3-Codex'},
      {v:'gpt-5.4',l:'GPT-5.4'},
      {v:'gpt-5.4-mini',l:'GPT-5.4 mini'},
      {v:'gpt-5.5',l:'GPT-5.5'},
      {v:'gemini-2.5-pro',l:'Gemini 2.5 Pro'},
      {v:'gemini-3-flash',l:'Gemini 3 Flash'},
      {v:'gemini-3.1-pro',l:'Gemini 3.1 Pro'},
      {v:'grok-code-fast-1',l:'Grok Code Fast 1'},
    ];
    var cur=(state.settings&&state.settings.copilotModel)||'';
    modelSel.innerHTML=MODELS.map(function(m){return '<option value="'+m.v+'"'+(m.v===cur?' selected':'')+'>'+m.l+'</option>';}).join('');
    modelSel.onchange=function(){
      vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{copilotModel:modelSel.value})});
    };
  }
}

${tasksPanelScript}
${profilePanelScript}
${settingsPanelScript}
${mcpConfigScript}
${connectionCardsScript}

document.getElementById('tabTasks').addEventListener('click',function(){showTab('tasks');});
document.getElementById('tabMcp').addEventListener('click',function(){showTab('mcp');});
document.getElementById('tabProfile').addEventListener('click',function(){showTab('profile');});
document.getElementById('tabSettings').addEventListener('click',function(){showTab('settings');});

window.addEventListener('message',function(e){
  var msg=e.data;
  if(msg.command==='update'){
    var pr=_pendingResume;
    state=msg;
    if(pr!==null){
      if(state.settings&&state.settings.resumeSession===pr){_pendingResume=null;}
      else{if(state.settings){state.settings.resumeSession=pr;}}
    }
    var loader=document.getElementById('sidebarLoader');if(loader){loader.style.display='none';}
    renderProviders();renderProviderBanner();renderLoop();renderTasks();showTab(activeTab);
    document.getElementById('cozempicBanner').style.display=msg.cozempicInstalled===false?'':'none';
    document.getElementById('hooksStatusBadge').style.display=msg.hooksInstalled?'':'none';
    document.getElementById('openCodeHooksStatusBadge').style.display=msg.openCodeHooksInstalled?'':'none';
  } else if(msg.command==='mcpEmailTestResult' && typeof window.renderMcpEmailTestResult==='function'){
    window.renderMcpEmailTestResult(msg);
  } else if(msg.command==='creativeAppsDetect' && typeof window.renderCreativeApps==='function'){
    window.renderCreativeApps(msg.apps||[]);
  } else if(msg.command==='creativeAppEnableResult' && typeof window.renderCreativeAppEnableResult==='function'){
    window.renderCreativeAppEnableResult(msg);
  } else if(msg.command==='syntheticmemDemoKey' && typeof window.renderSyntheticmemDemoKey==='function'){
    window.renderSyntheticmemDemoKey(msg);
  } else if(msg.command==='syntheticmemResult' && typeof window.renderSyntheticmemResult==='function'){
    window.renderSyntheticmemResult(msg);
  } else if(msg.command==='connections'){
    if(typeof msg.mcpStatusLine==='string' && msg.mcpStatusLine!==(state.mcpStatusLine||'')){
      state.mcpStatusLine=msg.mcpStatusLine;
      renderLoop();
    }
    renderConnections(msg);
  } else if(msg.command==='settingsFieldError'){
    window.renderSettingsFieldError(msg);
  } else if(msg.command==='mcpFieldError'){
    if(typeof setMcpStatus==='function'){ setMcpStatus('error', msg.error || 'Not saved.'); }
  } else if(msg.command==='opencodeModels'){
    var dl=document.getElementById('ocModelDatalist');
    if(dl){
      // Model names come from the opencode CLI. Build options with DOM APIs
      // so a name that contains markup cannot become HTML.
      dl.replaceChildren();
      var blankOpt=document.createElement('option');
      blankOpt.value='';
      dl.appendChild(blankOpt);
      var models=Array.isArray(msg.models)?msg.models:[];
      for(var mi=0;mi<models.length;mi++){
        var opt=document.createElement('option');
        opt.value=String(models[mi]);
        dl.appendChild(opt);
      }
      var ocInp=document.getElementById('opencodeModelInput');
      if(ocInp){
        ocInp.dataset.loaded='ready';
        // Don't clobber what the user is typing if the (up to 10s) models probe
        // lands while the search box is focused.
        if(document.activeElement!==ocInp){ocInp.value=(state.settings&&state.settings.opencodeModel)||'';}
        ocInp.onchange=function(){
          vscode.postMessage({command:'saveSettings',settings:Object.assign({},state.settings||{},{opencodeModel:ocInp.value})});
        };
      }
    }
  }
});
</script>
</body>
</html>`;
}
