import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const entry = join(projectRoot, 'dist', 'main.js');

async function freePort() {
  return await new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        rejectPort(new Error('Unable to allocate a port'));
        return;
      }
      const port = address.port;
      server.close(() => {
        resolvePort(port);
      });
    });
  });
}

async function waitForReady(url, child) {
  const deadline = Date.now() + 8000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Built server exited early with code ${String(child.exitCode)}`);
    }
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) {
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Built server did not become ready: ${String(lastError ?? 'timeout')}`);
}

if (process.argv.includes('--version')) {
  const result = spawn(process.execPath, [entry, '--version'], { encoding: 'utf8' });
  let stdout = '';
  result.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  const code = await new Promise((resolveExit) => {
    result.once('exit', resolveExit);
  });
  process.stdout.write(stdout);
  const metadata = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
  const expected = `proofrail ${String(metadata.version)}`;
  process.exit(code === 0 && stdout.trim() === expected ? 0 : 1);
}

const storeDir = mkdtempSync(join(tmpdir(), 'proofrail-smoke-'));
const port = await freePort();
const url = `http://127.0.0.1:${String(port)}`;
const child = spawn(
  process.execPath,
  [entry, 'serve', '--store', storeDir, '--port', String(port)],
  {
    cwd: projectRoot,
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', PROOFRAIL_LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'ignore', 'pipe'],
  },
);
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString('utf8');
});

try {
  await waitForReady(url, child);
  const index = await fetch(`${url}/`);
  const html = await index.text();
  if (index.status !== 200 || !html.includes('/assets/app.js')) {
    throw new Error('Built dashboard index was not served correctly');
  }
  const app = await fetch(`${url}/assets/app.js`);
  if (app.status !== 200 || !(app.headers.get('content-type') ?? '').includes('text/javascript')) {
    throw new Error('Built dashboard asset was not served correctly');
  }
  const exitCode = await new Promise((resolveExit) => {
    child.once('exit', resolveExit);
    child.kill('SIGTERM');
  });
  if (exitCode !== 0) {
    throw new Error(`Built server exited with code ${String(exitCode)}: ${stderr}`);
  }
  process.stdout.write('Build smoke check passed: dist CLI, server, and UI assets verified.\n');
} catch (error) {
  child.kill('SIGKILL');
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  rmSync(storeDir, { recursive: true, force: true });
}
