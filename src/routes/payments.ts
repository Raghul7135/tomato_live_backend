import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../errors.js';
import { verifyWebhookSignature } from '../services/payment.js';
import type { IStore } from '../store/interface.js';

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative().optional(),
  }),
});

export async function registerPaymentRoutes(app: FastifyInstance, store: IStore) {
  app.register(async function paymentScope(scoped) {
    // Preserve exact raw JSON string for HMAC-SHA256 verification
    scoped.addContentTypeParser(
      'application/json',
      { parseAs: 'string' },
      (req, body, done) => {
        const raw = typeof body === 'string' ? body : body.toString('utf8');
        (req as unknown as { rawBody?: string }).rawBody = raw;
        try {
          done(null, JSON.parse(raw));
        } catch (err) {
          done(err as Error, undefined);
        }
      }
    );

    scoped.post(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['Payments'],
          summary: 'Receive signed payment provider webhook',
          headers: {
            type: 'object',
            properties: {
              'x-signature': { type: 'string' },
            },
          },
          body: {
            type: 'object',
            required: ['id', 'type', 'data'],
            properties: {
              id: { type: 'string' },
              type: { type: 'string' },
              data: {
                type: 'object',
                required: ['order_id'],
                properties: {
                  order_id: { type: 'string' },
                  amount: { type: 'number' },
                },
              },
            },
          },
        },
      },
      async (request) => {
        const rawBody = (request as unknown as { rawBody?: string }).rawBody;
        if (rawBody === undefined) {
          throw new AppError(400, 'INVALID_BODY', 'Missing JSON body');
        }

        const sigHeader = request.headers['x-signature'];
        verifyWebhookSignature(
          typeof sigHeader === 'string' ? sigHeader : undefined,
          rawBody
        );

        const payload = webhookSchema.parse(request.body);
        const { duplicate, order } = await store.processPaymentWebhookIdempotent({
          eventId: payload.id,
          eventType: payload.type,
          orderId: payload.data.order_id,
          amount: payload.data.amount,
        });

        if (!duplicate && order && payload.type === 'payment.succeeded') {
          await store.publishTrackingEvent({
            type: 'status_changed',
            order_id: order.id,
            status: order.status,
            rider_id: order.rider_id,
            eta_seconds: order.eta_seconds,
            timestamp: new Date().toISOString(),
            message: 'Payment succeeded; order accepted',
          });
        }

        return {
          received: true,
          duplicate,
          order_id: payload.data.order_id,
          status: order?.status ?? null,
        };
      }
    );
  });
}
