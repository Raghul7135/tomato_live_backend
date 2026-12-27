import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth.js';
import { config } from '../config.js';
import { AppError } from '../errors.js';
import { calculateEtaSeconds } from '../services/geo.js';
import { validateTransition } from '../stateMachine.js';
import type { IStore } from '../store/interface.js';
import type { OrderStatus, TrackingEvent } from '../types.js';

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  customer_id: z.string().min(1).optional(),
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        quantity: z.number().int().positive(),
        price: z.number().nonnegative(),
      })
    )
    .optional(),
  total: z.number().nonnegative().optional(),
  pickup_location: latLngSchema.optional(),
  dropoff_location: latLngSchema.optional(),
  delivery_location: latLngSchema.optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

export async function registerOrderRoutes(app: FastifyInstance, store: IStore) {
  // POST /api/orders
  app.post(
    '/api/orders',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Create an order idempotently',
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string' },
          },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          properties: {
            restaurant_id: { type: 'string' },
            customer_id: { type: 'string' },
            items: { type: 'array' },
            total: { type: 'number' },
            pickup_location: { type: 'object' },
            dropoff_location: { type: 'object' },
          },
        },
      },
    },
    async (request, reply) => {
      const user = requireRole(request, ['customer', 'admin']);
      const idempotencyKey = request.headers['idempotency-key'];
      if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
        throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
      }

      const body = createOrderSchema.parse(request.body);
      const customerId = user.role === 'customer' ? user.sub : body.customer_id || user.sub;

      const restaurant = await store.getRestaurant(body.restaurant_id);
      const pickupLocation =
        body.pickup_location ||
        (restaurant ? { lat: restaurant.lat, lng: restaurant.lng } : { lat: 12.9716, lng: 77.5946 });

      const dropoffLocation =
        body.dropoff_location ||
        body.delivery_location || {
          lat: pickupLocation.lat + 0.015,
          lng: pickupLocation.lng + 0.015,
        };

      const items = body.items && body.items.length > 0 ? body.items : [{ name: 'Meal', quantity: 1, price: body.total ?? 250 }];
      const computedTotal =
        body.total !== undefined
          ? body.total
          : items.reduce((sum, item) => sum + item.price * item.quantity, 0);

      const requestHash = createHash('sha256')
        .update(
          JSON.stringify({
            restaurant_id: body.restaurant_id,
            customer_id: customerId,
            items,
            total: computedTotal,
            pickupLocation,
            dropoffLocation,
          })
        )
        .digest('hex');

      const recentDemand = await store.countRecentOrdersNear(
        pickupLocation,
        config.dispatchRadiusKm,
        300
      );
      const nearbyRiders = await store.findNearestOnlineRiders(
        pickupLocation,
        config.dispatchRadiusKm,
        20
      );
      const ratio = recentDemand / Math.max(1, nearbyRiders.length);
      const surgeMultiplier = ratio >= 3 ? 1.5 : ratio >= 2 ? 1.25 : 1.0;

      const etaSeconds = calculateEtaSeconds({
        status: 'PLACED',
        pickupLocation,
        dropoffLocation,
      });

      const orderId = `ord_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const { order, created } = await store.createOrderIdempotent({
        id: orderId,
        customer_id: customerId,
        restaurant_id: body.restaurant_id,
        items,
        total: computedTotal,
        pickup_location: pickupLocation,
        dropoff_location: dropoffLocation,
        idempotency_key: idempotencyKey.trim(),
        request_hash: requestHash,
        eta_seconds: etaSeconds,
        surge_multiplier: surgeMultiplier,
      });

      return reply.status(created ? 201 : 200).send(order);
    }
  );

  // GET /api/orders/:id
  app.get(
    '/api/orders/:id',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Get order details',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
        },
      },
    },
    async (request) => {
      const user = requireRole(request, ['customer', 'restaurant', 'rider', 'admin']);
      const { id } = request.params as { id: string };
      const order = await store.getOrder(id);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${id} not found`);
      }

      if (
        (user.role === 'customer' && order.customer_id !== user.sub) ||
        (user.role === 'restaurant' && order.restaurant_id !== user.sub) ||
        (user.role === 'rider' && order.rider_id !== user.sub)
      ) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      }

      const riderLocation = order.rider_id
        ? await store.getRiderLocation(order.rider_id)
        : null;

      return {
        ...order,
        rider_location: riderLocation
          ? { lat: riderLocation.lat, lng: riderLocation.lng, online: riderLocation.online }
          : null,
      };
    }
  );

  // POST /api/orders/:id/status
  app.post(
    '/api/orders/:id/status',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Transition order status',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
          },
        },
      },
    },
    async (request) => {
      const user = requireRole(request, ['customer', 'restaurant', 'rider', 'admin']);
      const { id } = request.params as { id: string };
      const { status: nextStatus } = updateStatusSchema.parse(request.body);

      const order = await store.getOrder(id);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${id} not found`);
      }

      if (user.role === 'customer' && order.customer_id !== user.sub) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot modify another customer order');
      }
      if (user.role === 'restaurant' && order.restaurant_id !== user.sub) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot modify another restaurant order');
      }

      validateTransition({
        from: order.status,
        to: nextStatus as OrderStatus,
        role: user.role,
        paymentStatus: order.payment_status,
        assignedRiderId: order.rider_id,
        actorId: user.sub,
      });

      const riderLocation = order.rider_id
        ? await store.getRiderLocation(order.rider_id)
        : null;

      const updatedEta = calculateEtaSeconds({
        status: nextStatus,
        pickupLocation: order.pickup_location,
        dropoffLocation: order.dropoff_location,
        riderLocation,
      });

      const releaseRider =
        (nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') &&
        order.rider_id !== null;

      const updated = await store.updateOrderStatus({
        orderId: order.id,
        status: nextStatus,
        etaSeconds: updatedEta,
        releaseRider,
      });

      await store.publishTrackingEvent({
        type: nextStatus === 'CANCELLED' ? 'order_cancelled' : 'status_changed',
        order_id: updated.id,
        status: updated.status,
        rider_id: updated.rider_id,
        rider_location: riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : null,
        eta_seconds: updated.eta_seconds,
        timestamp: new Date().toISOString(),
      });

      // Async dispatch: enqueue onto queue, NEVER dispatch inside HTTP request
      if (nextStatus === 'READY') {
        await store.enqueueDispatch({
          order_id: updated.id,
          attempt: 1,
          excluded_rider_ids: [],
        });
      }

      return updated;
    }
  );

  // GET /api/orders/:id/track (SSE)
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to live order tracking via Server-Sent Events (SSE)',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
        },
      },
    },
    async (request, reply) => {
      const user = requireRole(request, ['customer', 'restaurant', 'rider', 'admin'], true);
      const { id } = request.params as { id: string };
      const order = await store.getOrder(id);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${id} not found`);
      }

      if (
        (user.role === 'customer' && order.customer_id !== user.sub) ||
        (user.role === 'restaurant' && order.restaurant_id !== user.sub) ||
        (user.role === 'rider' && order.rider_id !== user.sub)
      ) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');
      }

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const sendEvent = (event: TrackingEvent) => {
        reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      };

      const riderLocation = order.rider_id
        ? await store.getRiderLocation(order.rider_id)
        : null;

      sendEvent({
        type: 'snapshot',
        order_id: order.id,
        status: order.status,
        rider_id: order.rider_id,
        rider_location: riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : null,
        eta_seconds: order.eta_seconds,
        timestamp: new Date().toISOString(),
      });

      const unsubscribe = store.subscribeTrackingEvents(order.id, sendEvent);
      const keepAlive = setInterval(() => {
        reply.raw.write(`: keepalive\n\n`);
      }, 15000);

      request.raw.on('close', () => {
        clearInterval(keepAlive);
        unsubscribe();
      });

      return reply;
    }
  );
}
