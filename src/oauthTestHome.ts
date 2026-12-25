import { makeTmp } from './testTmp.ts';

// Set before any autodev-cli import. os.homedir() caches the first value, and
// MCP sync writes under the home directory (Claude's project gate, a pruned
// Copilot file). Tests must not touch the real home. Removed when the test
// file finishes (see testTmp.ts).
const home = makeTmp('autodev-oauth-home-');
process.env.HOME = home;
process.env.USERPROFILE = home;
