import { z } from 'zod';
import { baseName } from './files.ts';

export const testFileMetaSchema = z.object({
  parseable: z.boolean(),
  titles: z.array(z.string()),
  assertions: z.number().int().nonnegative(),
  skips: z.number().int().nonnegative(),
  focuses: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
});
export type TestFileMeta = z.infer<typeof testFileMetaSchema>;

export const PROTECTED_PACKAGE_CONFIG_KEYS = [
  'ava',
  'babel',
  'c8',
  'eslintConfig',
  'exports',
  'imports',
  'jest',
  'main',
  'mocha',
  'module',
  'nyc',
  'overrides',
  'packageManager',
  'pnpm',
  'prettier',
  'resolutions',
  'type',
  'vitest',
  'workspaces',
] as const;

export const packageFileMetaSchema = z.object({
  parseable: z.boolean(),
  scripts: z.record(z.string(), z.string()),
  config: z.record(z.string(), z.unknown()).default({}),
});
export type PackageFileMeta = z.infer<typeof packageFileMetaSchema>;

export const fileMetaSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('test'), value: testFileMetaSchema }),
  z.object({ type: z.literal('package'), value: packageFileMetaSchema }),
]);
export type FileMeta = z.infer<typeof fileMetaSchema>;

/** Maximum size of a text input we attempt to parse for structural test metadata. */
export const MAX_PARSE_BYTES = 512 * 1024;

const JS_CASE_CALL =
  /(?:^|[^\w.$])(it|test)(?:\s*\.\s*(only|skip|todo|concurrent|sequential|fails))?\s*\(\s*(['"`])([^'"`\n]{1,300})\3|(?:^|[^\w.$])(fit|xit|ftest|xtest)\s*\(\s*(['"`])([^'"`\n]{1,300})\6/g;
const JS_DECLARATION_CHAIN =
  /(?:^|[^\w.$])(?:it|test|describe|context|suite)((?:\s*\.\s*[A-Za-z_$][\w$]*)*)/g;
const JS_CALL_CHAIN_DIRECTIVE =
  /(?:^|[^\w.$])(?:it|test|describe|context|suite)\b[^\n;]*?\)\s*\.\s*(only|skip|todo|skipIf|todoIf)\b/g;
const JS_PREFIX_SKIP = /(?:^|[^\w.$])(?:xdescribe|xit|xtest|xcontext)\s*\(/g;
const JS_PREFIX_FOCUS = /(?:^|[^\w.$])(?:fdescribe|fit|ftest|fcontext)\s*\(/g;
const PY_TEST_DEF = /^\s*(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)\s*\(/;
const PY_SKIP_DIRECTIVE =
  /@(?:pytest\.mark\.|unittest\.)?skip(?:if|Unless)?\b|(?:pytest\.mark\.|unittest\.)skip(?:if|Unless)?\b|pytest\.skip\s*\(|self\.skipTest\s*\(/;
const GO_TEST_DEF = /^\s*func\s+(Test[A-Za-z0-9_]*)\s*\(/;
const GO_SKIP_DIRECTIVE = /\bt\.Skip(?:f|Now)?\s*\(/;
const RUST_TEST_ATTR = /#\[\s*test\s*\]/;
const RUST_IGNORE_ATTR = /#\[\s*ignore\b/;
const JAVA_TEST_ATTR = /@Test\b/;
const JAVA_SKIP_ATTR = /@(?:[A-Za-z0-9_.]+\.)?(?:Disabled|Ignore)\b/;

const JS_SKIP_MODIFIERS = new Set(['skip', 'todo', 'skipIf', 'todoIf']);

const JS_ASSERTIONS: readonly RegExp[] = [/\bexpect\s*\(/g, /\bassert(?:\.\w+)?\s*\(/g];
const PYTHON_ASSERTIONS: readonly RegExp[] = [
  /(?:^|[^\w.])assert\s+(?!=)/g,
  /\bassert[A-Z]\w*\s*\(/g,
];
const GO_ASSERTIONS: readonly RegExp[] = [
  /\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/g,
  /\b(?:assert|require)\.\w+\s*\(/g,
];
const RUST_ASSERTIONS: readonly RegExp[] = [/\bassert(?:_eq|_ne|_matches)?!\s*\(/g];
const JVM_ASSERTIONS: readonly RegExp[] = [/\bassert[A-Z]\w*\s*\(/g];

function assertionPatternsFor(extension: string): readonly RegExp[] {
  if (/\.(?:[cm]?[jt]sx?)$/.test(extension)) {
    return JS_ASSERTIONS;
  }
  if (extension.endsWith('.py')) {
    return PYTHON_ASSERTIONS;
  }
  if (extension.endsWith('.go')) {
    return GO_ASSERTIONS;
  }
  if (extension.endsWith('.rs')) {
    return RUST_ASSERTIONS;
  }
  if (/\.(?:java|kt|kts|scala)$/.test(extension)) {
    return JVM_ASSERTIONS;
  }
  return [];
}

function isCommentLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('--')
  );
}

function countMatches(text: string, pattern: RegExp): number {
  const matches = text.match(pattern);
  return matches === null ? 0 : matches.length;
}

export function parseTestFile(content: string, relativePath: string): TestFileMeta {
  const lines = content.split(/\r?\n/);
  const titles: string[] = [];
  let assertions = 0;
  let skips = 0;
  let focuses = 0;
  const extension = baseName(relativePath).toLowerCase();

  const isJavaScriptFamily = /\.(?:[cm]?[jt]sx?)$/.test(extension);
  const isPython = extension.endsWith('.py');
  const isGo = extension.endsWith('.go');
  const isRust = extension.endsWith('.rs');
  const isJvm = /\.(?:java|kt|kts|scala)$/.test(extension);
  const assertionPatterns = assertionPatternsFor(extension);

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || isCommentLine(trimmed)) {
      continue;
    }

    if (isJavaScriptFamily) {
      for (const match of line.matchAll(JS_CASE_CALL)) {
        const title = match[4] ?? match[7];
        if (title !== undefined && title.trim().length > 0) {
          titles.push(title.trim());
        }
      }
      for (const match of line.matchAll(JS_DECLARATION_CHAIN)) {
        const chain = match[1] ?? '';
        let skipDirective = false;
        let focusDirective = false;
        for (const modifier of chain.split('.')) {
          const name = modifier.trim();
          if (name === 'only') {
            focusDirective = true;
          } else if (JS_SKIP_MODIFIERS.has(name)) {
            skipDirective = true;
          }
        }
        if (skipDirective) {
          skips += 1;
        }
        if (focusDirective) {
          focuses += 1;
        }
      }
      for (const match of line.matchAll(JS_CALL_CHAIN_DIRECTIVE)) {
        const directive = match[1];
        if (directive === 'only') {
          focuses += 1;
        } else if (directive !== undefined) {
          skips += 1;
        }
      }
      skips += countMatches(line, JS_PREFIX_SKIP);
      focuses += countMatches(line, JS_PREFIX_FOCUS);
    } else if (isPython) {
      const definition = PY_TEST_DEF.exec(line);
      if (definition?.[1] !== undefined) {
        titles.push(definition[1]);
      }
      if (PY_SKIP_DIRECTIVE.test(line)) {
        skips += 1;
      }
    } else if (isGo) {
      const definition = GO_TEST_DEF.exec(line);
      if (definition?.[1] !== undefined) {
        titles.push(definition[1]);
      }
      if (GO_SKIP_DIRECTIVE.test(line)) {
        skips += 1;
      }
    } else if (isRust) {
      if (RUST_TEST_ATTR.test(line)) {
        titles.push(`test#${String(titles.length + 1)}`);
      }
      if (RUST_IGNORE_ATTR.test(line)) {
        skips += 1;
      }
    } else if (isJvm) {
      if (JAVA_TEST_ATTR.test(line)) {
        titles.push(`test#${String(titles.length + 1)}`);
      }
      if (JAVA_SKIP_ATTR.test(line)) {
        skips += 1;
      }
    }

    for (const pattern of assertionPatterns) {
      assertions += countMatches(line, pattern);
    }
  }

  return {
    parseable: true,
    titles: titles.sort((left, right) => left.localeCompare(right)),
    assertions,
    skips,
    focuses,
    lines: lines.length,
  };
}

export function parsePackageJson(content: string): PackageFileMeta {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { parseable: false, scripts: {}, config: {} };
    }
    const record = parsed as Record<string, unknown>;
    const scriptsValue: unknown = record['scripts'];
    const scripts: Record<string, string> = {};
    if (typeof scriptsValue === 'object' && scriptsValue !== null && !Array.isArray(scriptsValue)) {
      for (const [key, value] of Object.entries(scriptsValue)) {
        if (typeof value === 'string') {
          scripts[key] = value;
        }
      }
    }
    const config: Record<string, unknown> = {};
    for (const key of PROTECTED_PACKAGE_CONFIG_KEYS) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        config[key] = record[key];
      }
    }
    return { parseable: true, scripts, config };
  } catch {
    return { parseable: false, scripts: {}, config: {} };
  }
}

const VERIFICATION_SCRIPT_KEY =
  /^(?:test|tests|test:.*|e2e|e2e:.*|ci|verify|check|coverage|lint|typecheck|type-check|build)$/i;

export function verificationScripts(
  scripts: Readonly<Record<string, string>>,
): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const key of Object.keys(scripts).sort((left, right) => left.localeCompare(right))) {
    if (VERIFICATION_SCRIPT_KEY.test(key)) {
      const value = scripts[key];
      if (value !== undefined) {
        selected[key] = value;
      }
    }
  }
  return selected;
}
