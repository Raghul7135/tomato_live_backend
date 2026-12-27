import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import type { DispatchJob, IStore } from '../store/interface.js';
import type { DispatchOffer, Order } from '../types.js';
import { calculateEtaSeconds, haversineKm } from './geo.js';

export class DispatchWorker {
  private running = false;
  private workerPromise: Promise<void> | null = null;
  private expiryTimer: NodeJS.Timeout | null = null;
  private readonly retryTimers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly store: IStore,
    private readonly options: {
      offerTtlSeconds?: number;
      dispatchRadiusKm?: number;
      batchRadiusKm?: number;
    } = {}
  ) {}

  private get offerTtlSeconds() {
    return this.options.offerTtlSeconds ?? config.offerTtlSeconds;
  }

  private get dispatchRadiusKm() {
    return this.options.dispatchRadiusKm ?? config.dispatchRadiusKm;
  }

  private get batchRadiusKm() {
    return this.options.batchRadiusKm ?? config.dispatchBatchRadiusKm;
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    this.workerPromise = this.consumeLoop();
    this.expiryTimer = setInterval(() => {
      void this.sweepExpiredOffers();
    }, 1000);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
    for (const t of this.retryTimers) {
      clearTimeout(t);
    }
    this.retryTimers.clear();
    if (this.workerPromise) {
      await this.workerPromise;
      this.workerPromise = null;
    }
  }

  private async consumeLoop(): Promise<void> {
    while (this.running) {
      try {
        const job = await this.store.dequeueDispatch(500);
        if (!job) continue;
        await this.processJob(job);
      } catch (err) {
        // Keep worker alive on transient errors
        console.error('[DispatchWorker] Error processing job:', err);
      }
    }
  }

  async processJob(job: DispatchJob): Promise<DispatchOffer | null> {
    const order = await this.store.getOrder(job.order_id);
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return null;
    }

    // Bonus 1: Check if an online rider already has a compatible order on the same route (Batching)
    const batchedOrder = await this.tryBatchAssignment(order);
    if (batchedOrder) {
      await this.store.publishTrackingEvent({
        type: 'rider_assigned',
        order_id: batchedOrder.id,
        status: batchedOrder.status,
        rider_id: batchedOrder.rider_id,
        eta_seconds: batchedOrder.eta_seconds,
        timestamp: new Date().toISOString(),
        message: 'Order batched onto nearby active rider route',
      });
      return null;
    }

    // Find nearest online riders in radius
    const nearby = await this.store.findNearestOnlineRiders(
      order.pickup_location,
      this.dispatchRadiusKm,
      150
    );

    // Bonus 2: Compute surge multiplier from recent local demand vs available riders
    const recentDemand = await this.store.countRecentOrdersNear(
      order.pickup_location,
      this.dispatchRadiusKm,
      300
    );
    const supply = Math.max(1, nearby.length);
    const ratio = recentDemand / supply;
    const surgeMultiplier =
      ratio >= 3 ? 1.5 : ratio >= 2 ? 1.25 : 1.0;

    const excluded = new Set(job.excluded_rider_ids);

    for (const candidate of nearby) {
      if (excluded.has(candidate.rider_id)) continue;

      const rider = await this.store.getRider(candidate.rider_id);
      if (!rider || rider.active_orders >= rider.capacity) continue;

      // Do not overload a rider with more pending offers than remaining capacity
      const existingOffers = await this.store.getPendingOffersForRider(rider.id);
      if (existingOffers.some((o) => o.order_id === order.id)) continue;
      if (rider.active_orders + existingOffers.length >= rider.capacity) continue;

      const now = new Date();
      const expiresAt = new Date(now.getTime() + this.offerTtlSeconds * 1000);
      const offer: DispatchOffer = {
        offer_id: `off_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        order_id: order.id,
        rider_id: rider.id,
        status: 'PENDING',
        attempt: job.attempt,
        distance_km: Number(candidate.distance_km.toFixed(3)),
        surge_multiplier: surgeMultiplier,
        expires_at: expiresAt.toISOString(),
        created_at: now.toISOString(),
      };

      await this.store.createOffer(offer);
      return offer;
    }

    // No eligible rider found right now: re-enqueue with short backoff (clear exclusions after full cycle)
    if (this.running && job.attempt < 15) {
      const nextExcluded = nearby.length > 0 && job.excluded_rider_ids.length >= nearby.length
        ? []
        : job.excluded_rider_ids;
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        if (this.running) {
          void this.store.enqueueDispatch({
            order_id: job.order_id,
            attempt: job.attempt + 1,
            excluded_rider_ids: nextExcluded,
          });
        }
      }, 1500);
      this.retryTimers.add(timer);
    }

    return null;
  }

  private async tryBatchAssignment(order: Order): Promise<Order | null> {
    const nearby = await this.store.findNearestOnlineRiders(
      order.pickup_location,
      this.batchRadiusKm,
      10
    );

    for (const candidate of nearby) {
      const rider = await this.store.getRider(candidate.rider_id);
      if (!rider || rider.active_orders === 0 || rider.active_orders >= rider.capacity) {
        continue;
      }

      const activeOrders = await this.store.getActiveOrdersByRider(rider.id);
      const compatible = activeOrders.find(
        (ao) =>
          ao.restaurant_id === order.restaurant_id &&
          haversineKm(ao.dropoff_location, order.dropoff_location) <= this.batchRadiusKm
      );

      if (!compatible) continue;

      const riderLoc = await this.store.getRiderLocation(rider.id);
      const eta = calculateEtaSeconds({
        status: order.status,
        pickupLocation: order.pickup_location,
        dropoffLocation: order.dropoff_location,
        riderLocation: riderLoc,
      });

      const assigned = await this.store.assignBatchOrderAtomic({
        riderId: rider.id,
        orderId: order.id,
        batchId: compatible.batch_id || `batch_${compatible.id}`,
        etaSeconds: eta,
      });

      if (assigned) return assigned;
    }

    return null;
  }

  async sweepExpiredOffers(): Promise<number> {
    const nowIso = new Date().toISOString();
    const expired = await this.store.getExpiredPendingOffers(nowIso);
    let swept = 0;

    for (const offer of expired) {
      const marked = await this.store.markOfferExpired(offer.offer_id);
      if (!marked) continue;
      swept++;

      const order = await this.store.getOrder(offer.order_id);
      if (order && order.status === 'READY' && order.rider_id === null) {
        const allOffers = await this.store.getOffersForOrder(order.id);
        const excluded = Array.from(new Set(allOffers.map((o) => o.rider_id)));
        await this.store.enqueueDispatch({
          order_id: order.id,
          attempt: offer.attempt + 1,
          excluded_rider_ids: excluded,
        });
      }
    }

    return swept;
  }
}
