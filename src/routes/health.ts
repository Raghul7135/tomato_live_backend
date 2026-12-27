import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';

export async function registerHealthRoutes(app: FastifyInstance) {
  app.get('/', { schema: { hide: true } }, async (_request, reply) => {
    return reply.redirect('/docs');
  });

  app.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Health check',
      },
    },
    async () => ({
      status: 'ok',
      storage: config.databaseUrl && config.redisUrl ? 'postgres+redis' : 'sqlite+memory',
      timestamp: new Date().toISOString(),
    })
  );
}
