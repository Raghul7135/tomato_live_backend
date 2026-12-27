import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth.js';
import { config } from '../config.js';
import { AppError } from '../errors.js';
import { calculateEtaSeconds } from '../services/geo.js';
import type { IStore } from '../store/interface.js';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_mps: z.number().nonnegative().optional(),
});

export async function registerRiderRoutes(app: FastifyInstance, store: IStore) {
  // POST /api/riders/:id/location
  app.post(
    '/api/riders/:id/location',
    {
      schema: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (refreshes 60s online TTL)',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number' },
            lng: { type: 'number' },
            heading: { type: 'number' },
            speed_mps: { type: 'number' },
          },
        },
      },
    },
    async (request) => {
      const user = requireRole(request, ['rider', 'admin']);
      const { id } = request.params as { id: string };
      if (user.role === 'rider' && user.sub !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
      }

      const rider = await store.getRider(id);
      if (!rider) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${id} not found`);
      }

      const body = locationSchema.parse(request.body);
      const nowIso = new Date().toISOString();

      await store.setRiderLocation(
        {
          rider_id: id,
          lat: body.lat,
          lng: body.lng,
          heading: body.heading,
          speed_mps: body.speed_mps,
          updated_at: nowIso,
          online: true,
        },
        config.riderOfflineSeconds
      );

      // Publish live location & updated ETA to all active orders for this rider
      const activeOrders = await store.getActiveOrdersByRider(id);
      await Promise.all(
        activeOrders.map(async (order) => {
          const eta = calculateEtaSeconds({
            status: order.status,
            pickupLocation: order.pickup_location,
            dropoffLocation: order.dropoff_location,
            riderLocation: { lat: body.lat, lng: body.lng },
            riderSpeedMps: body.speed_mps,
          });
          await store.publishTrackingEvent({
            type: 'rider_location',
            order_id: order.id,
            status: order.status,
            rider_id: id,
            rider_location: { lat: body.lat, lng: body.lng },
            eta_seconds: eta,
            timestamp: nowIso,
          });
        })
      );

      return { ok: true, rider_id: id, updated_at: nowIso, online: true };
    }
  );

  // GET /api/riders/:id/offers
  app.get(
    '/api/riders/:id/offers',
    {
      schema: {
        tags: ['Riders'],
        summary: 'List active dispatch offers for a rider',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
        },
      },
    },
    async (request) => {
      const user = requireRole(request, ['rider', 'admin']);
      const { id } = request.params as { id: string };
      if (user.role === 'rider' && user.sub !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
      }

      const offers = await store.getPendingOffersForRider(id);
      return {
        offers: offers.map((o) => ({
          offer_id: o.offer_id,
          order_id: o.order_id,
          distance_km: o.distance_km,
          surge_multiplier: o.surge_multiplier,
          expires_at: o.expires_at,
        })),
      };
    }
  );

  // POST /api/riders/:id/offers/:offerId/accept
  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      schema: {
        tags: ['Riders'],
        summary: 'Accept a dispatch offer atomically',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            offerId: { type: 'string' },
          },
        },
      },
    },
    async (request) => {
      const user = requireRole(request, ['rider', 'admin']);
      const { id, offerId } = request.params as { id: string; offerId: string };
      if (user.role === 'rider' && user.sub !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
      }

      const offer = await store.getOffer(offerId);
      if (!offer || offer.rider_id !== id) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found for rider ${id}`);
      }

      const order = await store.getOrder(offer.order_id);
      const riderLoc = await store.getRiderLocation(id);
      const eta = order
        ? calculateEtaSeconds({
            status: order.status,
            pickupLocation: order.pickup_location,
            dropoffLocation: order.dropoff_location,
            riderLocation: riderLoc,
          })
        : null;

      const result = await store.acceptOfferAtomic({
        riderId: id,
        offerId,
        nowIso: new Date().toISOString(),
        etaSeconds: eta,
      });

      if (!result.ok) {
        if (result.reason === 'OFFER_EXPIRED' && order && order.status === 'READY' && order.rider_id === null) {
          const allOffers = await store.getOffersForOrder(order.id);
          const hasPending = allOffers.some((o) => o.status === 'PENDING');
          if (!hasPending) {
            const excluded = Array.from(new Set(allOffers.map((o) => o.rider_id)));
            await store.enqueueDispatch({
              order_id: order.id,
              attempt: offer.attempt + 1,
              excluded_rider_ids: excluded,
            });
          }
        }
        const statusMap: Record<string, number> = {
          OFFER_NOT_FOUND: 404,
          OFFER_EXPIRED: 409,
          OFFER_NOT_PENDING: 409,
          ORDER_ALREADY_ASSIGNED: 409,
          RIDER_AT_CAPACITY: 409,
          ORDER_NOT_READY: 409,
        };
        throw new AppError(
          statusMap[result.reason] || 409,
          result.reason,
          `Cannot accept offer: ${result.reason}`
        );
      }

      await store.publishTrackingEvent({
        type: 'rider_assigned',
        order_id: result.order.id,
        status: result.order.status,
        rider_id: id,
        rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
        eta_seconds: result.order.eta_seconds,
        timestamp: new Date().toISOString(),
      });

      return {
        accepted: true,
        offer_id: result.offer.offer_id,
        order: result.order,
      };
    }
  );
}
