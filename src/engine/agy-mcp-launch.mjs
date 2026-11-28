#!/usr/bin/env node
// Starter for somora's MCP servers under the agy-cli engine.
//
//   node agy-mcp-launch.mjs <spec.json> <server-name>
//
// agy stores a conversation's MCP servers (command, args, env) when the
// conversation starts and starts them the same way on every later turn,
// whatever the agent file says by then (measured with agy 1.5.19). somora
// hands a server things that change between turns: the model that
// answers (file_read decides on images by it), the tool catalog, the
// environment. So the agent file names only this starter and a spec file
// per session, which agy-cli.ts rewrites before every turn; the starter
// reads the current entry and runs the real server with stdio passed
// through.
//
// Plain JavaScript on purpose: started by agy with `node`, before tsx.

import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const [specPath, name] = process.argv.slice(2);

function fail(message) {
  process.stderr.write(`agy-mcp-launch: ${message}\n`);
  process.exit(1);
}

if (!specPath || !name) fail('usage: agy-mcp-launch.mjs <spec.json> <server-name>');

let entry;
try {
  const spec = JSON.parse(readFileSync(specPath, 'utf8'));
  entry = spec?.servers?.[name];
} catch (err) {
  fail(`cannot read ${specPath}: ${err?.message ?? err}`);
}
if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args)) {
  fail(`no server "${name}" in ${specPath}`);
}

const child = spawn(entry.command, entry.args, {
  env: entry.env && typeof entry.env === 'object' ? entry.env : process.env,
  stdio: 'inherit',
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => child.kill(sig));
}
child.on('error', (err) => fail(`cannot start ${entry.command}: ${err?.message ?? err}`));
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
