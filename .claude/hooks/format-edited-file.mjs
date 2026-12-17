import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

function fail(message) {
  process.stderr.write(`Proofrail format hook: ${message}\n`);
  process.exit(2);
}

function isInside(parent, candidate) {
  const rel = relative(parent, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function readPayload() {
  try {
    const parsed = JSON.parse(readFileSync(0, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function realPathOrResolved(path) {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

const payload = readPayload();
if (payload === null) {
  fail('could not read hook JSON input');
}

const toolInput = payload.tool_input;
const rawFilePath =
  typeof toolInput === 'object' && toolInput !== null ? toolInput.file_path : undefined;
if (typeof rawFilePath !== 'string' || rawFilePath.length === 0) {
  process.exit(0);
}

const projectDir = realPathOrResolved(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
const payloadCwd =
  typeof payload.cwd === 'string' && payload.cwd.length > 0 ? payload.cwd : projectDir;
const cwd = realPathOrResolved(payloadCwd);
const candidatePath = resolve(cwd, rawFilePath);

if (!existsSync(candidatePath)) {
  process.exit(0);
}

const filePath = realPathOrResolved(candidatePath);
if (![projectDir, cwd].some((root) => isInside(root, filePath))) {
  // Formatting is only allowed for files that resolve inside the project or cwd.
  process.exit(0);
}

const prettierBinary = join(projectDir, 'node_modules', 'prettier', 'bin', 'prettier.cjs');
if (!existsSync(prettierBinary)) {
  fail('Prettier is not installed in this checkout; run `pnpm install` first');
}

const result = spawnSync(
  process.execPath,
  [prettierBinary, '--write', '--ignore-unknown', '--', filePath],
  {
    cwd: projectDir,
    encoding: 'utf8',
    timeout: 20_000,
    env: process.env,
  },
);

if (result.error) {
  fail(`could not run Prettier: ${result.error.message}`);
}

if (result.status !== 0) {
  const detail = (result.stderr || result.stdout || 'unknown Prettier error')
    .trim()
    .split('\n')
    .slice(0, 8)
    .join('\n');
  fail(`Prettier failed for ${relative(projectDir, filePath) || filePath}:\n${detail}`);
}
