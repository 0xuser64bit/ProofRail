import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

export type SandboxBackend = 'sandbox-exec' | 'bwrap' | 'none';

export interface SandboxAvailability {
  readonly backend: SandboxBackend;
  readonly binaryPath: string | null;
  readonly detail: string;
}

export interface SandboxCommandInput {
  readonly backend: SandboxAvailability;
  readonly command: string;
  readonly workspaceDir: string;
  readonly tmpDir: string;
  readonly baseDir: string;
}

export interface SandboxInvocation {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export class SandboxUnavailableError extends Error {
  readonly code = 'SANDBOX_UNAVAILABLE';

  constructor(detail: string) {
    super(`Required sandbox confinement is unavailable: ${detail}`);
    this.name = 'SandboxUnavailableError';
  }
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(name: string): string | null {
  const pathValue = process.env['PATH'] ?? '';
  for (const directory of pathValue.split(delimiter)) {
    if (directory.length === 0) {
      continue;
    }
    const candidate = join(directory, name);
    if (existsSync(candidate) && isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

function canRunBubblewrap(binaryPath: string): boolean {
  const probe = spawnSync(
    binaryPath,
    ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '/bin/true'],
    { timeout: 3000, stdio: 'ignore' },
  );
  return probe.status === 0 && probe.error === undefined;
}

let cachedAvailability: SandboxAvailability | undefined;

/** Detect the strongest confinement backend available on this host. No best-effort fallback exists. */
export function detectSandbox(): SandboxAvailability {
  if (cachedAvailability !== undefined) {
    return cachedAvailability;
  }
  let availability: SandboxAvailability;
  if (process.platform === 'darwin') {
    const binaryPath = '/usr/bin/sandbox-exec';
    if (existsSync(binaryPath) && isExecutable(binaryPath)) {
      availability = {
        backend: 'sandbox-exec',
        binaryPath,
        detail:
          'macOS sandbox-exec with network denial, write confinement, and home-directory/temp read denial',
      };
    } else {
      availability = {
        backend: 'none',
        binaryPath: null,
        detail: 'sandbox-exec is not available on this macOS host',
      };
    }
  } else if (process.platform === 'linux') {
    const binaryPath = findInPath('bwrap');
    if (binaryPath === null) {
      availability = {
        backend: 'none',
        binaryPath: null,
        detail: 'bubblewrap (bwrap) is not installed',
      };
    } else if (!canRunBubblewrap(binaryPath)) {
      availability = {
        backend: 'none',
        binaryPath: null,
        detail: 'bubblewrap is installed but cannot create required namespaces on this host',
      };
    } else {
      availability = {
        backend: 'bwrap',
        binaryPath,
        detail:
          'bubblewrap user namespace with read-only root, private network namespace, and workspace bind',
      };
    }
  } else {
    availability = {
      backend: 'none',
      binaryPath: null,
      detail: `unsupported platform ${process.platform}`,
    };
  }
  cachedAvailability = availability;
  return availability;
}

function quoteSandboxString(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** Build the macOS Seatbelt profile: no network, writes only in the run directory, no home reads. */
export function buildSandboxExecProfile(
  baseDir: string,
  _workspaceDir: string,
  _tmpDir: string,
): string {
  const normalizedBase = resolve(baseDir);
  const base = quoteSandboxString(normalizedBase);
  const ancestors: string[] = [];
  let current = dirname(normalizedBase);
  for (;;) {
    ancestors.push(`(literal ${quoteSandboxString(current)})`);
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write* (subpath "/"))',
    `(allow file-write* (subpath ${base}) (literal "/dev/null"))`,
    '(deny file-read* (subpath "/Users") (subpath "/home") (subpath "/root") (subpath "/private/etc") (subpath "/etc") (subpath "/private/tmp") (subpath "/tmp") (subpath "/private/var/folders") (subpath "/Volumes") (subpath "/var/root") (subpath "/private/var/root"))',
    `(allow file-read* (literal "/private/tmp") (literal "/tmp") ${ancestors.join(' ')} (subpath ${base}))`,
  ].join('\n');
}

/** Construct a sanitized environment with no inherited secrets or host home directory. */
export function buildSanitizedEnv(tmpDir: string): Record<string, string> {
  const nodeDir = dirname(process.execPath);
  const pathParts = [
    nodeDir,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const uniquePath = [...new Set(pathParts)].join(':');
  return {
    PATH: uniquePath,
    HOME: tmpDir,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    LANG: 'C',
    LC_ALL: 'C',
    TERM: 'dumb',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CI: 'true',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

export function buildSandboxInvocation(input: SandboxCommandInput): SandboxInvocation {
  const { backend } = input;
  if (backend.backend === 'none' || backend.binaryPath === null) {
    throw new SandboxUnavailableError(backend.detail);
  }
  const env = buildSanitizedEnv(input.tmpDir);

  if (backend.backend === 'sandbox-exec') {
    const profile = buildSandboxExecProfile(input.baseDir, input.workspaceDir, input.tmpDir);
    return {
      file: backend.binaryPath,
      args: ['-p', profile, '/bin/sh', '-c', input.command],
      env,
    };
  }

  const envArgs: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    envArgs.push('--setenv', key, value);
  }
  // Build a minimal read-only root rather than binding all of "/": host home
  // directories and other users' data must not be readable from the sandbox.
  const readOnlyPaths = [
    '/usr',
    '/bin',
    '/sbin',
    '/lib',
    '/lib64',
    '/lib32',
    '/etc/alternatives',
    '/etc/ld.so.cache',
    '/etc/ld.so.conf',
    '/etc/ld.so.conf.d',
    '/etc/passwd',
    '/etc/group',
    '/etc/nsswitch.conf',
    '/etc/localtime',
    dirname(process.execPath),
  ];
  const bindArgs: string[] = [];
  const seen = new Set<string>();
  for (const candidate of readOnlyPaths) {
    if (seen.has(candidate) || !existsSync(candidate)) {
      continue;
    }
    seen.add(candidate);
    bindArgs.push('--ro-bind', candidate, candidate);
  }
  return {
    file: backend.binaryPath,
    args: [
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--tmpfs',
      '/',
      ...bindArgs,
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--bind',
      input.baseDir,
      input.baseDir,
      '--chdir',
      input.workspaceDir,
      '--clearenv',
      ...envArgs,
      '/bin/sh',
      '-c',
      input.command,
    ],
    env: {},
  };
}
