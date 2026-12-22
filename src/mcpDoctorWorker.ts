// ---------------------------------------------------------------------------
// Bundled MCP doctor, in its own process.
//
// The extension host must not run a full check on its main thread: the
// library walks the disk and starts probes, and that stalls the editor.
// `mcpDoctor.ts` spawns this file (the esbuild bundle in a VSIX, where
// `autodev-cli` is inlined and node_modules is not shipped). One JSON object
// on stdout. SIGTERM stops the probes this process started.
// ---------------------------------------------------------------------------

import {
  killMcpDoctorProbes,
  repairMcpDoctor,
  runMcpDoctor,
} from 'autodev-cli/mcp-doctor';

interface WorkerRequest {
  dir?: string;
  full?: boolean;
  repair?: boolean;
}

// Set by the extension so Electron runs this file as node; probes must not inherit it.
delete process.env.ELECTRON_RUN_AS_NODE;

function stopProbes(): void {
  try { killMcpDoctorProbes(); } catch { /* best effort */ }
}

process.on('SIGTERM', () => {
  stopProbes();
  process.exit(143);
});

function writeReport(report: unknown): void {
  const body = report && typeof report === 'object' ? report : { error: 'The MCP check gave no answer.' };
  // Exit after the write. A probe pipe the library has not closed yet would
  // keep this process alive, and the host would then time the check out and
  // throw the report away.
  stopProbes();
  process.stdout.write(JSON.stringify(body), () => {
    process.exit(0);
  });
}

async function main(): Promise<void> {
  let req: WorkerRequest = {};
  try { req = JSON.parse(process.argv[2] ?? '') as WorkerRequest; } catch { req = {}; }
  const dir = typeof req.dir === 'string' ? req.dir : '';
  const full = req.full === true;
  const repair = req.repair === true;
  const deep = full || repair;
  const libraryOpts = {
    deadlineMs: deep ? 120_000 : 60_000,
    versionProbe: deep,
    probeThirdParty: false,
    ...(deep ? { timeoutMs: 30_000 } : {}),
  };
  const report = repair ? await repairMcpDoctor(dir, libraryOpts) : await runMcpDoctor(dir, libraryOpts);
  writeReport(report);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  writeReport({ error: message.slice(0, 300) || 'The MCP check failed.' });
});
