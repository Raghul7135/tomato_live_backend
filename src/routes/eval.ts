import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { signToken } from '../auth.js';
import { config } from '../config.js';
import type { IStore } from '../store/interface.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(1),
  restaurants: z.number().int().min(0).max(200).default(1),
  customers: z.number().int().min(0).max(500).default(1),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export async function registerEvalRoutes(app: FastifyInstance, store: IStore) {
  if (!config.enableEvalHooks) return;

  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval Hooks'],
        summary: 'Seed test riders, restaurants, and customers with JWT tokens',
        body: {
          type: 'object',
          properties: {
            riders: { type: 'integer' },
            restaurants: { type: 'integer' },
            customers: { type: 'integer' },
            near: {
              type: 'object',
              properties: {
                lat: { type: 'number' },
                lng: { type: 'number' },
              },
            },
            rider_capacity: { type: 'integer' },
          },
        },
      },
    },
    async (request) => {
      const body = evalActorsSchema.parse(request.body ?? {});
      const nowIso = new Date().toISOString();

      const riders: Array<{ id: string; token: string; capacity: number }> = [];
      for (let i = 0; i < body.riders; i++) {
        const id = `rider_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await store.createRider({
          id,
          name: `Eval Rider ${i + 1}`,
          capacity: body.rider_capacity,
          active_orders: 0,
          created_at: nowIso,
        });

        // Seed rider online near the requested coordinate with tiny jitter
        const jitterLat = (i % 5) * 0.0005;
        const jitterLng = Math.floor(i / 5) * 0.0005;
        await store.setRiderLocation(
          {
            rider_id: id,
            lat: body.near.lat + jitterLat,
            lng: body.near.lng + jitterLng,
            updated_at: nowIso,
            online: true,
          },
          config.riderOfflineSeconds
        );

        riders.push({
          id,
          token: signToken(id, 'rider'),
          capacity: body.rider_capacity,
        });
      }

      const restaurants: Array<{ id: string; token: string }> = [];
      for (let i = 0; i < body.restaurants; i++) {
        const id = `rest_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await store.createRestaurant({
          id,
          name: `Eval Restaurant ${i + 1}`,
          lat: body.near.lat,
          lng: body.near.lng,
          created_at: nowIso,
        });
        restaurants.push({
          id,
          token: signToken(id, 'restaurant'),
        });
      }

      const customers: Array<{ id: string; token: string }> = [];
      for (let i = 0; i < body.customers; i++) {
        const id = `cust_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await store.createCustomer({
          id,
          name: `Eval Customer ${i + 1}`,
          created_at: nowIso,
        });
        customers.push({
          id,
          token: signToken(id, 'customer'),
        });
      }

      return { riders, restaurants, customers };
    }
  );
}
