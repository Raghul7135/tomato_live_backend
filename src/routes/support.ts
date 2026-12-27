import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth.js';
import { SupportAgent } from '../services/supportAgent.js';
import type { IStore } from '../store/interface.js';

const askSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(1).max(1000),
});

export async function registerSupportRoutes(app: FastifyInstance, store: IStore) {
  const agent = new SupportAgent(store);

  app.post(
    '/api/support/ask',
    {
      schema: {
        tags: ['AI Support'],
        summary: 'Ask AI support about an order using grounded tool calls',
        body: {
          type: 'object',
          required: ['order_id', 'question'],
          properties: {
            order_id: { type: 'string' },
            question: { type: 'string' },
          },
        },
      },
    },
    async (request) => {
      requireRole(request, ['customer', 'restaurant', 'rider', 'admin']);
      const { order_id, question } = askSchema.parse(request.body);
      return agent.ask(order_id, question);
    }
  );
}
