// Which model a session runs on: its own override, else the agent's
// default. One copy for the turn and the session routes — they used to
// keep two identical ones.

import { resolveAnyRef, modelForKind, type Config } from '../config/types.ts';
import type { Persona } from '../persona/loader.ts';

export function resolveEffectiveModel(
  config: Config,
  persona: Persona,
  sessionMeta: Record<string, unknown>,
) {
  const override = sessionMeta.modelOverride;
  const ref = typeof override === 'string' && override.length > 0 ? override : persona.model;
  if (!ref) return null;
  const resolved = resolveAnyRef(config, ref);
  return resolved ? modelForKind(resolved, persona.kind) : null;
}

/**
 * The session's own model when config.yaml no longer has it (an alias
 * removed since the session was set to it), else null. Such a session
 * does not fall back to the agent's default on its own — that would
 * switch provider and cost without anyone deciding it (2026-12-21
 * report); the clients say so and offer the default instead.
 */
export function missingSessionModel(config: Config, sessionMeta: Record<string, unknown>): string | null {
  const override = sessionMeta.modelOverride;
  if (typeof override !== 'string' || override.length === 0) return null;
  return resolveAnyRef(config, override) ? null : override;
}
