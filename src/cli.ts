import { createApplication } from './app.ts';
import { APP_NAME, APP_VERSION } from './app-info.ts';
import { ConfigurationError, loadConfig, type AppConfig } from './config/env.ts';
import { createLogger } from './logging/logger.ts';

const USAGE = [
  'Usage: proofrail [--help] [--version]',
  '',
  'Proofrail foundation shell. No product workflows are implemented yet.',
  '',
  'Options:',
  '  -h, --help     Show this help message',
  '  -v, --version  Print the version',
  '',
].join('\n');

export function runCli(argv: readonly string[] = process.argv.slice(2)): number {
  const flag = argv.length === 1 ? argv[0] : undefined;

  if (flag === '--help' || flag === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }

  if (flag === '--version' || flag === '-v') {
    process.stdout.write(`${APP_NAME} ${APP_VERSION}\n`);
    return 0;
  }

  if (argv.length > 0) {
    process.stderr.write(`Unexpected arguments: ${argv.join(' ')}\n\n${USAGE}`);
    return 2;
  }

  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      process.stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }

  const logger = createLogger(
    {
      service: APP_NAME,
      version: APP_VERSION,
      environment: config.environment,
      level: config.logLevel,
    },
    process.stdout,
  );

  const application = createApplication({ logger });

  try {
    application.run();
    return 0;
  } catch (error) {
    logger.error({ event: 'application.failed', err: error }, 'Proofrail foundation shell failed');
    return 1;
  }
}
