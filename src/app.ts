import type { Logger } from 'pino';

export function createApplication({ logger }: { readonly logger: Logger }) {
  const log = logger.child({ component: 'application' });

  return {
    run(): void {
      log.info({ event: 'application.started' }, 'Proofrail foundation shell started');
      log.info(
        { event: 'application.stopped' },
        'Proofrail foundation shell finished; no product workflows are implemented',
      );
    },
  };
}
