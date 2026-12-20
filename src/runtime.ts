import { join, resolve } from 'node:path';
import type { Logger } from 'pino';
import {
  createProofrailServer,
  type ProofrailServer,
  type ServerAddress,
} from './server/server.ts';
import { openDatabase, type ProofrailDatabase } from './storage/database.ts';
import { createStore, type ProofrailStore } from './storage/store.ts';
import { detectSandbox, type SandboxAvailability } from './verification/sandbox.ts';
import { createProcessor, type ProcessorOptions, type RunProcessor } from './workflow/processor.ts';
import { processPendingPromotions } from './workflow/promotion.ts';

export type ProcessorOverrides = Partial<
  Pick<
    ProcessorOptions,
    | 'ownerId'
    | 'concurrency'
    | 'leaseTtlMs'
    | 'heartbeatIntervalMs'
    | 'pollIntervalMs'
    | 'recoverAllRunning'
    | 'maxOutputBytes'
    | 'verify'
  >
>;

export interface RuntimeOptions {
  readonly storeDir: string;
  readonly host?: string;
  readonly port?: number;
  readonly logger: Logger;
  readonly sandbox?: SandboxAvailability;
  readonly uiDir?: string;
  readonly startedAt?: number;
  readonly processor?: ProcessorOverrides;
}

export interface ProofrailRuntime {
  readonly storeDir: string;
  readonly artifactsDir: string;
  readonly sandbox: SandboxAvailability;
  readonly store: ProofrailStore;
  readonly processor: RunProcessor;
  readonly server: ProofrailServer;
  start(): Promise<ServerAddress>;
  close(): Promise<void>;
}

export function createRuntime(options: RuntimeOptions): ProofrailRuntime {
  const storeDir = resolve(options.storeDir);
  const database: ProofrailDatabase = openDatabase(storeDir);
  const store = createStore(database.db, database.path);
  const artifactsDir = join(storeDir, 'artifacts');
  const sandbox = options.sandbox ?? detectSandbox();
  const log = options.logger.child({ component: 'runtime' });
  const processor = createProcessor({
    store,
    logger: options.logger,
    sandbox,
    ...options.processor,
  });
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4319;
  const server = createProofrailServer({
    store,
    processor,
    logger: options.logger,
    artifactsDir,
    sandbox,
    ...(options.uiDir !== undefined ? { uiDir: options.uiDir } : {}),
    ...(options.startedAt !== undefined ? { startedAt: options.startedAt } : {}),
  });
  let started = false;
  let closed = false;

  async function close(): Promise<void> {
    if (closed) {
      return;
    }
    closed = true;
    await server.close();
    await processor.stop();
    database.close();
    log.info({ event: 'runtime.stopped' }, 'Proofrail runtime stopped');
  }

  return {
    storeDir,
    artifactsDir,
    sandbox,
    store,
    processor,
    server,

    async start(): Promise<ServerAddress> {
      if (closed) {
        throw new Error('Runtime is already closed');
      }
      if (started) {
        const existing = server.address();
        if (existing !== null) {
          return existing;
        }
      }
      processor.start();
      try {
        const address = await server.listen(host, port);
        started = true;
        log.info(
          {
            event: 'server.listening',
            url: address.url,
            sandbox: sandbox.backend,
            storeDir,
          },
          'Proofrail control plane listening',
        );
        try {
          const recovered = await processPendingPromotions({ store, artifactsDir });
          if (recovered > 0) {
            log.info(
              { event: 'promotion.recovered', count: recovered },
              'Resumed pending draft bundle promotions',
            );
          }
        } catch (error) {
          log.error(
            { event: 'promotion.recovery_failed', err: error },
            'Promotion recovery failed',
          );
        }
        return address;
      } catch (error) {
        await close();
        throw error;
      }
    },

    close,
  };
}
