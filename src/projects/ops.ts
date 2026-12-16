// The changes a project accepts, in one place for both callers: the
// agents' project_update tool and the web's PATCH /projects/:slug. The
// two used to carry their own copy of this switch, and the copies had
// already drifted (the route knew `workdir`, the tool description did
// not).
//
// Ops are applied to a copy, in order; the first failing op throws and
// nothing is written. `validateCardDefaults` runs after the ops, because
// it needs the disk (does the agent exist, is it a builder?).

import { z } from 'zod';
import type { Config } from '../config/types.ts';
import { resolveAnyRef } from '../config/types.ts';
import { loadPersona } from '../persona/loader.ts';
import { resolveAgent } from '../tmux/detection/manifests.ts';
import { listCardIds } from './cards/store.ts';
import { validatePathRef } from './scheme.ts';
import { listProjects } from './store.ts';
import { CARD_EXECUTION_MODES, CARD_PREFIX_RE, type CardDefaults, type ProjectFrontmatter } from './types.ts';

export const SET_FIELD_NAMES = ['name', 'description', 'color', 'expires', 'workdir', 'showInOverview'] as const;

const CardDefaultsInput = z
  .object({
    agent: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    mode: z.enum(CARD_EXECUTION_MODES).nullable().optional(),
    tool: z.string().nullable().optional(),
    toolModel: z.string().nullable().optional(),
    builder: z.string().nullable().optional(),
    instructions: z.string().nullable().optional(),
  })
  .strict();

export const ProjectOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set_field'), field: z.enum(SET_FIELD_NAMES), value: z.union([z.string(), z.boolean()]).nullable() }),
  z.object({ op: z.literal('set_entity'), entity: z.string().min(1) }),
  z.object({ op: z.literal('add_path'), ref: z.string().min(1), label: z.string().min(1).optional() }),
  z.object({ op: z.literal('remove_path'), ref: z.string().min(1) }),
  z.object({ op: z.literal('set_path_label'), ref: z.string().min(1), label: z.string().nullable() }),
  z.object({ op: z.literal('move_path'), ref: z.string().min(1), index: z.number().int().min(0) }),
  z.object({ op: z.literal('set_tags'), tags: z.array(z.string().min(1)) }),
  z.object({ op: z.literal('set_card_defaults'), defaults: CardDefaultsInput.nullable() }),
  z.object({ op: z.literal('set_card_prefix'), prefix: z.string().min(1) }),
  z.object({ op: z.literal('archive'), reason: z.string().optional() }),
  z.object({ op: z.literal('unarchive') }),
]);
export type ProjectOp = z.infer<typeof ProjectOpSchema>;

/** A clean CardDefaults: trimmed, empty and null fields left out; none at all → undefined. */
function cleanDefaults(input: z.infer<typeof CardDefaultsInput> | null): CardDefaults | undefined {
  if (!input) return undefined;
  const out: CardDefaults = {};
  for (const key of ['agent', 'model', 'tool', 'toolModel', 'builder'] as const) {
    const v = input[key];
    if (typeof v === 'string' && v.trim() !== '') out[key] = v.trim();
  }
  if (input.mode) out.mode = input.mode;
  if (typeof input.instructions === 'string' && input.instructions.trim() !== '') out.instructions = input.instructions.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

function refsOf(paths: ProjectFrontmatter['paths']): string {
  return paths.map((p) => p.ref).join(', ') || '(none)';
}

/** Apply `ops` to a copy of `current`. Throws on the first bad op. */
export function applyProjectOps(current: ProjectFrontmatter, ops: ProjectOp[], config: Config, now: () => string): ProjectFrontmatter {
  const next: ProjectFrontmatter = {
    ...current,
    tags: [...current.tags],
    paths: current.paths.map((p) => ({ ...p })),
    ...(current.cardDefaults ? { cardDefaults: { ...current.cardDefaults } } : {}),
  };
  const findPath = (ref: string, op: string): number => {
    const idx = next.paths.findIndex((p) => p.ref === ref);
    if (idx < 0) throw new Error(`${op}: no path with ref '${ref}' (available: ${refsOf(next.paths)})`);
    return idx;
  };
  for (const op of ops) {
    switch (op.op) {
      case 'set_field': {
        if (op.field === 'showInOverview') {
          // A flag: true or "true" sets it; false, "false", null or "" clears it.
          const v = typeof op.value === 'string' ? op.value.trim().toLowerCase() : op.value;
          if (v === true || v === 'true') next.showInOverview = true;
          else if (v === false || v === 'false' || v === null || v === '') delete next.showInOverview;
          else throw new Error(`set_field showInOverview: value must be true or false, not '${String(op.value)}'`);
          break;
        }
        if (typeof op.value === 'boolean') throw new Error(`set_field ${op.field}: value must be a string or null`);
        const value = op.value;
        if (op.field === 'name') {
          if (value === null || value.trim().length === 0) throw new Error('set_field name: value must be a non-empty string');
          next.name = value.trim();
        } else if (op.field === 'expires') {
          next.expires = value === null || value.trim() === '' ? null : value.trim();
        } else if (value === null || value.trim() === '') {
          delete next[op.field];
        } else {
          next[op.field] = op.field === 'description' ? value : value.trim();
        }
        break;
      }
      case 'set_entity': {
        const entities = config.projects?.entities ?? [];
        if (!entities.some((e) => e.slug === op.entity)) {
          throw new Error(`set_entity: unknown entity '${op.entity}' — available: ${entities.map((e) => e.slug).join(', ') || '(none configured)'}`);
        }
        next.entity = op.entity;
        break;
      }
      case 'add_path': {
        const result = validatePathRef(op.ref, config);
        if (!result.ok) throw new Error(`add_path '${op.ref}': ${result.error}`);
        if (next.paths.some((p) => p.ref === op.ref)) throw new Error(`add_path: ref '${op.ref}' already in paths`);
        next.paths.push({ ref: op.ref, ...(op.label ? { label: op.label } : {}) });
        break;
      }
      case 'remove_path': {
        next.paths.splice(findPath(op.ref, 'remove_path'), 1);
        break;
      }
      case 'set_path_label': {
        const p = next.paths[findPath(op.ref, 'set_path_label')]!;
        if (op.label === null || op.label.trim() === '') delete p.label;
        else p.label = op.label.trim();
        break;
      }
      case 'move_path': {
        const [p] = next.paths.splice(findPath(op.ref, 'move_path'), 1);
        next.paths.splice(Math.min(op.index, next.paths.length), 0, p!);
        break;
      }
      case 'set_tags': {
        next.tags = [...new Set(op.tags.map((t) => t.trim()).filter((t) => t !== ''))];
        break;
      }
      case 'set_card_defaults': {
        const d = cleanDefaults(op.defaults);
        if (d) next.cardDefaults = d;
        else delete next.cardDefaults;
        break;
      }
      case 'set_card_prefix': {
        const prefix = op.prefix.trim().toUpperCase();
        if (!CARD_PREFIX_RE.test(prefix)) throw new Error(`set_card_prefix: '${op.prefix}' is not a card prefix — a letter, then up to five letters or digits (HC, WS2)`);
        next.cardPrefix = prefix;
        break;
      }
      case 'archive': {
        next.archived = true;
        next.archivedAt = now();
        if (op.reason !== undefined) next.archiveReason = op.reason;
        break;
      }
      case 'unarchive': {
        next.archived = false;
        delete next.archivedAt;
        delete next.archiveReason;
        break;
      }
    }
  }
  return next;
}

/**
 * Check card defaults against what exists: the agent and the builder
 * are agents (the builder one of kind builder), the model resolves, the
 * tmux tool is a coding agent somora knows. Returns the problem, or null.
 */
export async function validateCardDefaults(d: CardDefaults | undefined, config: Config): Promise<string | null> {
  if (!d) return null;
  if (d.agent && !(await loadPersona(d.agent).catch(() => null))) return `card defaults: agent '${d.agent}' does not exist`;
  if (d.model && !resolveAnyRef(config, d.model)) return `card defaults: model '${d.model}' is not configured (use an alias or provider/id from GET /models)`;
  if (d.tool && resolveAgent(d.tool) === null) return `card defaults: '${d.tool}' is not a coding agent somora knows for tmux (GET /projects/card-options lists them)`;
  if (d.builder) {
    const b = await loadPersona(d.builder).catch(() => null);
    if (!b) return `card defaults: builder '${d.builder}' does not exist`;
    if (b.kind !== 'builder') return `card defaults: '${d.builder}' is not a builder agent (kind: ${b.kind})`;
  }
  return null;
}

/** Refuse a prefix change that would rename existing cards or clash
 *  with another project's prefix. Returns the problem, or null. */
export async function checkCardPrefixChange(slug: string, before: string | undefined, after: string | undefined): Promise<string | null> {
  if (before === after) return null;
  if (before !== undefined && (await listCardIds(slug)).length > 0) {
    return `card prefix: '${slug}' already has cards named ${before}-…; the prefix cannot change any more`;
  }
  if (after !== undefined) {
    const clash = (await listProjects()).find((p) => p.slug !== slug && p.cardPrefix === after);
    if (clash) return `card prefix '${after}' is taken by project '${clash.slug}'`;
  }
  return null;
}

/** The checks after applyProjectOps that need the disk, for both callers. */
export async function validateProjectChange(before: ProjectFrontmatter, next: ProjectFrontmatter, config: Config): Promise<string | null> {
  if (JSON.stringify(before.cardDefaults ?? null) !== JSON.stringify(next.cardDefaults ?? null)) {
    const bad = await validateCardDefaults(next.cardDefaults, config);
    if (bad) return bad;
  }
  return checkCardPrefixChange(next.slug, before.cardPrefix, next.cardPrefix);
}
