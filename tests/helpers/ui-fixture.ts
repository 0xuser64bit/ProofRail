import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function createTestUiDir(baseDir: string): string {
  const uiDir = join(baseDir, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(
    join(uiDir, 'index.html'),
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Proofrail Test UI</title><link rel="stylesheet" href="/assets/styles.css"></head><body><h1>Proofrail Test UI</h1><script type="module" src="/assets/app.js"></script></body></html>\n',
  );
  writeFileSync(
    join(uiDir, 'styles.css'),
    `body { color: #111; background: #fff; }\n${'.spacer { padding: 0; }\n'.repeat(40)}`,
  );
  writeFileSync(
    join(uiDir, 'app.js'),
    `export const payload = ${JSON.stringify('ui-payload-'.repeat(60))};\n`,
  );
  writeFileSync(join(uiDir, 'theme.js'), "document.documentElement.dataset.theme = 'light';\n");
  writeFileSync(
    join(uiDir, 'favicon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#111"/></svg>\n',
  );
  return uiDir;
}

export function readUiFixtureFile(uiDir: string, filename: string): string {
  return readFileSync(join(uiDir, filename), 'utf8');
}
