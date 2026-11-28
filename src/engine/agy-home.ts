// somora's own Antigravity home (`~/.somora/agy-home`, passed to the agy
// child as HOME).
//
// agy keeps everything under `$HOME/.gemini/`: the login
// (`antigravity-cli/antigravity-oauth-token`), conversations, logs, and in
// `config/` the agents, MCP servers, rules and skills it loads into every
// session. Run against the person's own home, a somora agent would pick up
// their rules, skills and MCP servers, and fill their conversation list.
// It has no flag or variable for another config folder (measured with agy
// 1.5.19: it follows HOME and nothing else), so the child gets its own HOME.
//
// The login is the one thing shared, as for grok-home: whichever copy of
// the token file expires later wins and is copied to the other side.
// Pushed back only when the person has an agy login of their own.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../server/logger.ts';

/** The token file inside a HOME, relative to it. */
const TOKEN_RELATIVE = join('.gemini', 'antigravity-cli', 'antigravity-oauth-token');

export function somoraAgyHome(): string {
  return join(process.env.SOMORA_HOME ?? join(homedir(), '.somora'), 'agy-home');
}

/** Where agy reads its agents, MCP servers and rules inside somora's home. */
export function agyConfigDir(home = somoraAgyHome()): string {
  return join(home, '.gemini', 'config');
}

/** agy's own data (conversations, brain, logs) inside somora's home. */
export function agyDataDir(home = somoraAgyHome()): string {
  return join(home, '.gemini', 'antigravity-cli');
}

/**
 * The folder agy is started in. agy loads AGENTS.md, GEMINI.md and
 * `.agents/rules` from its working folder and every parent up to the
 * repository root, and nothing turns that off. somora keeps a project's
 * or workspace's AGENTS.md away from the model on every engine (codex:
 * `project_doc_max_bytes: 0`, grok: `agentsMd: false`; a somora agent's
 * own folder holds its persona as AGENTS.md). So agy starts in this empty
 * folder, and the system prompt names the real working folder.
 */
export function agyWorkspaceDir(home = somoraAgyHome()): string {
  return join(home, 'workspace');
}

export function userAgyTokenPath(): string {
  return join(homedir(), TOKEN_RELATIVE);
}

export function somoraAgyTokenPath(home = somoraAgyHome()): string {
  return join(home, TOKEN_RELATIVE);
}

/** Expiry of the access token in an agy token file, or -1 when unreadable. */
export function agyTokenExpiry(path: string): number {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { token?: { expiry?: unknown } };
    const t = typeof parsed.token?.expiry === 'string' ? Date.parse(parsed.token.expiry) : NaN;
    return Number.isFinite(t) ? t : -1;
  } catch {
    return -1;
  }
}

export interface AgyHomeSync {
  action: 'pulled' | 'pushed' | 'noop' | 'missing';
  userTokenPath: string;
  somoraTokenPath: string;
}

/** Create somora's agy home and bring both logins in step. */
export function syncAgyHome(): AgyHomeSync {
  const home = somoraAgyHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(join(agyConfigDir(home), 'agents'), { recursive: true, mode: 0o700 });
  mkdirSync(agyWorkspaceDir(home), { recursive: true, mode: 0o700 });
  mkdirSync(agyDataDir(home), { recursive: true, mode: 0o700 });

  const userTokenPath = userAgyTokenPath();
  const somoraTokenPath = somoraAgyTokenPath(home);
  const userExists = existsSync(userTokenPath);
  const somoraExists = existsSync(somoraTokenPath);
  if (!userExists && !somoraExists) return { action: 'missing', userTokenPath, somoraTokenPath };

  const userExp = userExists ? agyTokenExpiry(userTokenPath) : -2;
  const somoraExp = somoraExists ? agyTokenExpiry(somoraTokenPath) : -2;
  // Equal expiry: the newer file wins (a fresh login).
  const userWins =
    userExp > somoraExp ||
    (userExp === somoraExp && userExists && somoraExists && statSync(userTokenPath).mtimeMs > statSync(somoraTokenPath).mtimeMs);
  const somoraWins = somoraExp > userExp;
  try {
    if (userWins && userExists) {
      copyFileSync(userTokenPath, somoraTokenPath);
      chmodSync(somoraTokenPath, 0o600);
      logger.info({ msg: 'engine.agy_auth_synced', direction: 'pulled' });
      return { action: 'pulled', userTokenPath, somoraTokenPath };
    }
    // Only to a person who uses agy themselves: somora never creates a
    // ~/.gemini for someone who logged in through somora alone.
    if (somoraWins && somoraExists && userExists) {
      copyFileSync(somoraTokenPath, userTokenPath);
      chmodSync(userTokenPath, 0o600);
      logger.info({ msg: 'engine.agy_auth_synced', direction: 'pushed' });
      return { action: 'pushed', userTokenPath, somoraTokenPath };
    }
  } catch (err) {
    logger.warn({ msg: 'engine.agy_auth_sync_failed', err: String(err) });
  }
  return { action: 'noop', userTokenPath, somoraTokenPath };
}

/** Environment for the agy child: somora's own home, no self-update. */
export function agyChildEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: somoraAgyHome(),
    // The binary changes only when the person updates it on purpose
    // (a background update between two turns changed tool names before,
    // on other CLIs).
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    // The login as a file in somora's home on every platform. Without it
    // agy keeps it in the macOS Keychain (or a desktop keyring) unless it
    // detects an SSH session (measured on macOS 27, agy 1.5.19: "Using
    // file-based token storage because SSH session detected"), and a
    // `somora agy login` or a token refresh under a LaunchAgent would land
    // where somora's login check and the sync with ~/.gemini never look.
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  };
}
