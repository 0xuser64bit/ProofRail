import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Suggest a reasonable local verification command based on repository metadata. */
export async function suggestVerifyCommand(root: string): Promise<string> {
  try {
    const packageJsonPath = join(root, 'package.json');
    if (await exists(packageJsonPath)) {
      let hasTestScript = false;
      try {
        const parsed: unknown = JSON.parse(await readFile(packageJsonPath, 'utf8'));
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const scripts: unknown = (parsed as Record<string, unknown>)['scripts'];
          if (typeof scripts === 'object' && scripts !== null && !Array.isArray(scripts)) {
            const test: unknown = (scripts as Record<string, unknown>)['test'];
            hasTestScript = typeof test === 'string' && test.trim().length > 0;
          }
        }
      } catch {
        hasTestScript = false;
      }
      if (hasTestScript) {
        if (
          (await exists(join(root, 'pnpm-lock.yaml'))) ||
          (await exists(join(root, 'pnpm-workspace.yaml')))
        ) {
          return 'pnpm test';
        }
        if (await exists(join(root, 'yarn.lock'))) {
          return 'yarn test';
        }
        if ((await exists(join(root, 'bun.lock'))) || (await exists(join(root, 'bun.lockb')))) {
          return 'bun test';
        }
        return 'npm test';
      }
    }
    if (
      (await exists(join(root, 'pytest.ini'))) ||
      (await exists(join(root, 'tox.ini'))) ||
      (await exists(join(root, 'pyproject.toml')))
    ) {
      return 'pytest';
    }
    if (await exists(join(root, 'go.mod'))) {
      return 'go test ./...';
    }
    if (await exists(join(root, 'Cargo.toml'))) {
      return 'cargo test';
    }
    if (await exists(join(root, 'Makefile'))) {
      return 'make test';
    }
  } catch {
    // Suggestion is best effort; repository execution still requires an explicit command.
  }
  return '';
}
