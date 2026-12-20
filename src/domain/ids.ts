import { randomBytes } from 'node:crypto';

export type EntityPrefix = 'repo' | 'bl' | 'run' | 'evt' | 'art';

/** Generate a short, URL-safe, collision-resistant identifier with a type prefix. */
export function createId(prefix: EntityPrefix): string {
  return `${prefix}_${randomBytes(10).toString('hex')}`;
}
