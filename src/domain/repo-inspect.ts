import { constants } from 'node:fs';
import { access, open } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_PACKAGE_JSON_BYTES = 512 * 1024;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function readRegularPackageJson(path: string): Promise<string | null> {
  try {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size > MAX_PACKAGE_JSON_BYTES) {
        return null;
      }
      return await handle.readFile({ encoding: 'utf8' });
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Suggest a reasonable local verification command based on repository metadata. */
export async function suggestVerifyCommand(root: string): Promise<string> {
  try {
    const packageJsonPath = join(root, 'package.json');
    if (await exists(packageJsonPath)) {
      let hasTestScript = false;
      const packageJson = await readRegularPackageJson(packageJsonPath);
      if (packageJson !== null) {
        try {
          const parsed: unknown = JSON.parse(packageJson);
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
