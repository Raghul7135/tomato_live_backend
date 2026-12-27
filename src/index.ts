import { buildApp } from './app.js';
import { config } from './config.js';

async function main() {
  const { app, store, worker } = await buildApp({ logger: true });

  const shutdown = async () => {
    app.log.info('Shutting down Tomato Live...');
    await worker.stop();
    await app.close();
    await store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ port: config.port, host: config.host });
  app.log.info(`Tomato Live listening on http://${config.host}:${config.port}`);
  app.log.info(`OpenAPI docs available at http://${config.host}:${config.port}/docs`);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
