import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerErrorHandler } from './errors.js';
import { createRateLimitHook, RateLimiter } from './plugins/rateLimit.js';
import { registerEvalRoutes } from './routes/eval.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerPaymentRoutes } from './routes/payments.js';
import { registerRiderRoutes } from './routes/riders.js';
import { registerSupportRoutes } from './routes/support.js';
import { DispatchWorker } from './services/dispatchWorker.js';
import { createStore, type IStore } from './store/index.js';

export interface AppContext {
  app: FastifyInstance;
  store: IStore;
  worker: DispatchWorker;
}

export async function buildApp(options: {
  store?: IStore;
  enableRateLimit?: boolean;
  offerTtlSeconds?: number;
  startWorker?: boolean;
  logger?: boolean;
} = {}): Promise<AppContext> {
  const app = Fastify({
    logger: options.logger ?? false,
  });

  const store = options.store ?? createStore();
  await store.init();

  const worker = new DispatchWorker(store, {
    offerTtlSeconds: options.offerTtlSeconds,
  });

  await app.register(cors, { origin: true });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description: 'Order dispatch, high-frequency rider location ingestion, live SSE tracking, payment webhooks, and AI support.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  app.setErrorHandler(registerErrorHandler);

  if (options.enableRateLimit !== false) {
    const limiter = new RateLimiter(500, 250);
    app.addHook('onRequest', createRateLimitHook(limiter));
  }

  await registerHealthRoutes(app);
  await registerOrderRoutes(app, store);
  await registerRiderRoutes(app, store);
  await registerPaymentRoutes(app, store);
  await registerSupportRoutes(app, store);
  await registerEvalRoutes(app, store);

  if (options.startWorker !== false) {
    worker.start();
  }

  return { app, store, worker };
}
