// ---------------------------------------------------------------------------
// "AutoDev: Check MCP setup" — run `autodev mcp doctor` and show the report.
//
// The panel is the readable result. Repair is one click when the doctor marks
// a finding repairable: it runs the same CLI with `--repair` and nothing else.
// A command string in the report is text, not a button. The folder is the
// workspace that is open, never a path from the webview.
// ---------------------------------------------------------------------------

import * as crypto from 'crypto';
import * as vscode from 'vscode';
import {
  doctorView,
  formatDoctorText,
  mcpDoctorPanelHtml,
  repairedNote,
  runMcpDoctor,
  type DoctorPanelState,
  type DoctorSummary,
} from './mcpDoctor';

export const CHECK_MCP_COMMAND = 'autodev.checkMcpSetup';

interface CommandDeps {
  log: (message: string) => void;
}

export function registerMcpDoctorCommand(context: vscode.ExtensionContext, deps: CommandDeps): void {
  const ui = new McpDoctorPanel(context, deps.log);
  context.subscriptions.push(
    vscode.commands.registerCommand(CHECK_MCP_COMMAND, () => ui.open()),
    { dispose: () => ui.dispose() },
  );
}

class McpDoctorPanel {
  private panel: vscode.WebviewPanel | undefined;
  private root: string | undefined;
  private summary: DoctorSummary | null = null;
  private note = '';
  private phase: DoctorPanelState['phase'] = 'ready';
  private busy = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: (message: string) => void,
  ) {}

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }

  private workspaceRoot(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  async open(): Promise<void> {
    const root = this.workspaceRoot();
    if (!root) {
      void vscode.window.showWarningMessage('AutoDev: Open a workspace folder before checking MCP setup.');
      return;
    }
    this.root = root;
    this.note = '';
    this.ensurePanel();
    await this.check(true);
  }

  private extensionVersion(): string {
    const version = this.context.extension.packageJSON?.version;
    return typeof version === 'string' ? version : '';
  }

  private ensurePanel(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'autodev.mcpDoctor',
      'MCP setup',
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    this.panel = panel;
    panel.onDidDispose(() => { if (this.panel === panel) { this.panel = undefined; } });
    panel.webview.onDidReceiveMessage((msg: unknown) => {
      const command = msg && typeof msg === 'object' && 'command' in msg
        ? (msg as { command?: unknown }).command
        : undefined;
      // The only actions. A path or a shell command in the message is ignored.
      if (command === 'repair') { void this.repair(); }
      else if (command === 'recheck') { void this.check(true); }
    });
    this.context.subscriptions.push(panel);
  }

  private state(): DoctorPanelState {
    return {
      workspace: this.root ?? '',
      phase: this.phase,
      summary: this.summary,
      ...(this.note ? { note: this.note } : {}),
      ...(this.extensionVersion() ? { extensionVersion: this.extensionVersion() } : {}),
    };
  }

  private render(): void {
    if (!this.panel) { return; }
    const nonce = crypto.randomBytes(16).toString('base64');
    this.panel.webview.html = mcpDoctorPanelHtml(this.state(), nonce);
  }

  private async check(full: boolean): Promise<void> {
    const live = this.workspaceRoot();
    if (!live) {
      void vscode.window.showWarningMessage('AutoDev: Open a workspace folder before checking MCP setup.');
      return;
    }
    this.root = live;
    if (this.busy) { return; }
    this.busy = true;
    this.phase = 'checking';
    this.note = '';
    this.render();
    const root = this.root;
    const summary = await runMcpDoctor(root, { full, force: true }, {
      extensionPath: this.context.extensionUri.fsPath,
    });
    this.busy = false;
    if (this.root !== root) {
      if (this.root) { await this.check(full); }
      return;
    }
    this.summary = summary;
    this.phase = 'ready';
    this.render();
    this.log(formatDoctorText(summary, root));
    if (summary.ok && summary.repairable) {
      const headline = doctorView(summary, { quiet: false })?.headline ?? 'MCP setup can be repaired.';
      // Block the panel's Repair while this dialog is up, so the two cannot both run.
      this.busy = true;
      let picked: string | undefined;
      try {
        picked = await vscode.window.showWarningMessage(headline, 'Repair');
      } finally {
        this.busy = false;
      }
      if (picked === 'Repair' && this.workspaceRoot() === root) { await this.repair(); }
    }
  }

  private async repair(): Promise<void> {
    const live = this.workspaceRoot();
    if (!live) {
      void vscode.window.showWarningMessage('AutoDev: Open a workspace folder before checking MCP setup.');
      return;
    }
    this.root = live;
    if (this.busy) { return; }
    this.busy = true;
    this.phase = 'repairing';
    this.render();
    const root = this.root;
    const summary = await runMcpDoctor(root, { full: true, repair: true }, {
      extensionPath: this.context.extensionUri.fsPath,
    });
    this.busy = false;
    if (this.root !== root) {
      if (this.root) { await this.check(true); }
      return;
    }
    this.summary = summary;
    this.note = repairedNote(summary);
    this.phase = 'ready';
    this.render();
    this.log(formatDoctorText(summary, root));
    this.log(this.note);
  }
}
