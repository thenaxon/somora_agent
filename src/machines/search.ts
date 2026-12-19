import { rgArgs } from '../tools/file/local.ts';
import type { SearchQuery } from './types.ts';

/** ripgrep's arguments for a query, without the path. */
export function searchArgs(q: SearchQuery): string[] {
  return q.pattern === undefined ? ['--files', '--no-messages', '--no-require-git'] : rgArgs(q.pattern, q.limit ?? 50, q);
}
