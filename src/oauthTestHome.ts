import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Set before any autodev-cli import. os.homedir() caches the first value, and
// MCP sync writes under the home directory (Claude's project gate, a pruned
// Copilot file). Tests must not touch the real home.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-oauth-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
