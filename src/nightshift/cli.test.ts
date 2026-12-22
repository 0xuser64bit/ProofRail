import { describe, expect, it } from 'vitest';
import { parseNightshiftArgs } from './cli.ts';

describe('parseNightshiftArgs', () => {
  it('preserves every equals sign in an inline option value', () => {
    const parsed = parseNightshiftArgs(['--command=FOO=bar pnpm test', '--repo=/tmp/a=b']);
    expect(parsed.values.get('command')).toBe('FOO=bar pnpm test');
    expect(parsed.values.get('repo')).toBe('/tmp/a=b');
  });
});
