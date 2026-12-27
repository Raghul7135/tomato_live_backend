import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from '../errors.js';
import { haversineKm } from '../services/geo.js';
import type {
  Customer,
  DispatchOffer,
  LatLng,
  Order,
  OrderStatus,
  PaymentStatus,
  Restaurant,
  Rider,
  RiderLocation,
  TrackingEvent,
} from '../types.js';
import type {
  CreateOrderInput,
  DispatchJob,
  IStore,
  NearbyRider,
} from './interface.js';

interface GeoEntry {
  loc: RiderLocation;
  expiresAtMs: number;
}

export class SqliteStore implements IStore {
  private db: DatabaseSync;
  private geoMap = new Map<string, GeoEntry>();
  private queue: DispatchJob[] = [];
  private queueWaiters: Array<(job: DispatchJob | null) => void> = [];
  private emitter = new EventEmitter();

  constructor(private readonly dbPath: string = ':memory:') {
    this.db = new DatabaseSync(this.dbPath);
    this.emitter.setMaxListeners(1000);
  }

  async init(): Promise<void> {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS riders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL DEFAULT 2,
        active_orders INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS restaurants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS customers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        restaurant_id TEXT NOT NULL,
        rider_id TEXT,
        status TEXT NOT NULL,
        payment_status TEXT NOT NULL,
        items_json TEXT NOT NULL,
        total REAL NOT NULL,
        pickup_lat REAL NOT NULL,
        pickup_lng REAL NOT NULL,
        dropoff_lat REAL NOT NULL,
        dropoff_lng REAL NOT NULL,
        eta_seconds INTEGER,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        batch_id TEXT,
        ready_at TEXT,
        picked_up_at TEXT,
        delivered_at TEXT,
        cancelled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        customer_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        order_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (customer_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        order_id TEXT NOT NULL,
        processed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dispatch_offers (
        offer_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        rider_id TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        distance_km REAL NOT NULL,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON dispatch_offers(rider_id, status);
      CREATE INDEX IF NOT EXISTS idx_offers_order_status ON dispatch_offers(order_id, status);
      CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders(rider_id, status);
    `);
  }

  async close(): Promise<void> {
    for (const waiter of this.queueWaiters) {
      waiter(null);
    }
    this.queueWaiters = [];
    this.db.close();
  }

  private mapOrder(row: Record<string, unknown>): Order {
    return {
      id: String(row.id),
      customer_id: String(row.customer_id),
      restaurant_id: String(row.restaurant_id),
      rider_id: row.rider_id ? String(row.rider_id) : null,
      status: String(row.status) as OrderStatus,
      payment_status: String(row.payment_status) as PaymentStatus,
      items: JSON.parse(String(row.items_json)),
      total: Number(row.total),
      pickup_location: { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) },
      dropoff_location: { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) },
      eta_seconds: row.eta_seconds !== null && row.eta_seconds !== undefined ? Number(row.eta_seconds) : null,
      surge_multiplier: Number(row.surge_multiplier ?? 1),
      batch_id: row.batch_id ? String(row.batch_id) : null,
      ready_at: row.ready_at ? String(row.ready_at) : null,
      picked_up_at: row.picked_up_at ? String(row.picked_up_at) : null,
      delivered_at: row.delivered_at ? String(row.delivered_at) : null,
      cancelled_at: row.cancelled_at ? String(row.cancelled_at) : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  private mapOffer(row: Record<string, unknown>): DispatchOffer {
    return {
      offer_id: String(row.offer_id),
      order_id: String(row.order_id),
      rider_id: String(row.rider_id),
      status: String(row.status) as DispatchOffer['status'],
      attempt: Number(row.attempt),
      distance_km: Number(row.distance_km),
      surge_multiplier: Number(row.surge_multiplier ?? 1),
      expires_at: String(row.expires_at),
      created_at: String(row.created_at),
    };
  }

  async createRider(rider: Rider): Promise<void> {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO riders (id, name, capacity, active_orders, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(rider.id, rider.name, rider.capacity, rider.active_orders, rider.created_at);
  }

  async getRider(id: string): Promise<Rider | null> {
    const row = this.db.prepare(`SELECT * FROM riders WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      capacity: Number(row.capacity),
      active_orders: Number(row.active_orders),
      created_at: String(row.created_at),
    };
  }

  async createRestaurant(restaurant: Restaurant): Promise<void> {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO restaurants (id, name, lat, lng, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(restaurant.id, restaurant.name, restaurant.lat, restaurant.lng, restaurant.created_at);
  }

  async getRestaurant(id: string): Promise<Restaurant | null> {
    const row = this.db.prepare(`SELECT * FROM restaurants WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      lat: Number(row.lat),
      lng: Number(row.lng),
      created_at: String(row.created_at),
    };
  }

  async createCustomer(customer: Customer): Promise<void> {
    this.db
      .prepare(`INSERT OR REPLACE INTO customers (id, name, created_at) VALUES (?, ?, ?)`)
      .run(customer.id, customer.name, customer.created_at);
  }

  async getCustomer(id: string): Promise<Customer | null> {
    const row = this.db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      created_at: String(row.created_at),
    };
  }

  async createOrderIdempotent(
    input: CreateOrderInput
  ): Promise<{ order: Order; created: boolean }> {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          `SELECT request_hash, order_id FROM idempotency_keys
           WHERE customer_id = ? AND idempotency_key = ?`
        )
        .get(input.customer_id, input.idempotency_key) as
        | { request_hash: string; order_id: string }
        | undefined;

      if (existing) {
        if (existing.request_hash !== input.request_hash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key already used with a different request payload'
          );
        }
        const orderRow = this.db
          .prepare(`SELECT * FROM orders WHERE id = ?`)
          .get(existing.order_id) as Record<string, unknown>;
        this.db.exec('COMMIT');
        return { order: this.mapOrder(orderRow), created: false };
      }

      this.db
        .prepare(
          `INSERT INTO orders (
            id, customer_id, restaurant_id, rider_id, status, payment_status,
            items_json, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
            eta_seconds, surge_multiplier, batch_id, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        )
        .run(
          input.id,
          input.customer_id,
          input.restaurant_id,
          JSON.stringify(input.items),
          input.total,
          input.pickup_location.lat,
          input.pickup_location.lng,
          input.dropoff_location.lat,
          input.dropoff_location.lng,
          input.eta_seconds,
          input.surge_multiplier,
          now,
          now
        );

      this.db
        .prepare(
          `INSERT INTO idempotency_keys (customer_id, idempotency_key, request_hash, order_id, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(input.customer_id, input.idempotency_key, input.request_hash, input.id, now);

      const createdRow = this.db
        .prepare(`SELECT * FROM orders WHERE id = ?`)
        .get(input.id) as Record<string, unknown>;
      this.db.exec('COMMIT');
      return { order: this.mapOrder(createdRow), created: true };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async getOrder(id: string): Promise<Order | null> {
    const row = this.db.prepare(`SELECT * FROM orders WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapOrder(row) : null;
  }

  async updateOrderStatus(params: {
    orderId: string;
    status: OrderStatus;
    paymentStatus?: PaymentStatus;
    etaSeconds?: number | null;
    releaseRider?: boolean;
  }): Promise<Order> {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const currentRow = this.db
        .prepare(`SELECT * FROM orders WHERE id = ?`)
        .get(params.orderId) as Record<string, unknown> | undefined;
      if (!currentRow) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${params.orderId} not found`);
      }

      const riderId = currentRow.rider_id ? String(currentRow.rider_id) : null;

      this.db
        .prepare(
          `UPDATE orders SET
            status = ?,
            payment_status = COALESCE(?, payment_status),
            eta_seconds = COALESCE(?, eta_seconds),
            ready_at = CASE WHEN ? = 'READY' AND ready_at IS NULL THEN ? ELSE ready_at END,
            picked_up_at = CASE WHEN ? = 'PICKED_UP' AND picked_up_at IS NULL THEN ? ELSE picked_up_at END,
            delivered_at = CASE WHEN ? = 'DELIVERED' AND delivered_at IS NULL THEN ? ELSE delivered_at END,
            cancelled_at = CASE WHEN ? = 'CANCELLED' AND cancelled_at IS NULL THEN ? ELSE cancelled_at END,
            updated_at = ?
          WHERE id = ?`
        )
        .run(
          params.status,
          params.paymentStatus ?? null,
          params.etaSeconds !== undefined ? params.etaSeconds : null,
          params.status,
          now,
          params.status,
          now,
          params.status,
          now,
          params.status,
          now,
          now,
          params.orderId
        );

      if (params.releaseRider && riderId) {
        this.db
          .prepare(
            `UPDATE riders SET active_orders = MAX(0, active_orders - 1) WHERE id = ?`
          )
          .run(riderId);
      }

      if (params.status === 'CANCELLED') {
        this.db
          .prepare(
            `UPDATE dispatch_offers SET status = 'CANCELLED' WHERE order_id = ? AND status = 'PENDING'`
          )
          .run(params.orderId);
      }

      const updated = this.db
        .prepare(`SELECT * FROM orders WHERE id = ?`)
        .get(params.orderId) as Record<string, unknown>;
      this.db.exec('COMMIT');
      return this.mapOrder(updated);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async getActiveOrdersByRider(riderId: string): Promise<Order[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')`
      )
      .all(riderId) as Record<string, unknown>[];
    return rows.map((r) => this.mapOrder(r));
  }

  async countRecentOrdersNear(
    location: LatLng,
    radiusKm: number,
    windowSeconds: number
  ): Promise<number> {
    const since = new Date(Date.now() - windowSeconds * 1000).toISOString();
    const rows = this.db
      .prepare(`SELECT pickup_lat, pickup_lng FROM orders WHERE created_at >= ?`)
      .all(since) as Array<{ pickup_lat: number; pickup_lng: number }>;

    let count = 0;
    for (const r of rows) {
      if (haversineKm(location, { lat: r.pickup_lat, lng: r.pickup_lng }) <= radiusKm) {
        count++;
      }
    }
    return count;
  }

  async processPaymentWebhookIdempotent(params: {
    eventId: string;
    eventType: string;
    orderId: string;
    amount?: number;
  }): Promise<{ duplicate: boolean; order: Order | null }> {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingEvent = this.db
        .prepare(`SELECT event_id FROM webhook_events WHERE event_id = ?`)
        .get(params.eventId) as { event_id: string } | undefined;

      if (existingEvent) {
        const orderRow = this.db
          .prepare(`SELECT * FROM orders WHERE id = ?`)
          .get(params.orderId) as Record<string, unknown> | undefined;
        this.db.exec('COMMIT');
        return { duplicate: true, order: orderRow ? this.mapOrder(orderRow) : null };
      }

      const orderRow = this.db
        .prepare(`SELECT * FROM orders WHERE id = ?`)
        .get(params.orderId) as Record<string, unknown> | undefined;

      if (!orderRow) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${params.orderId} not found`);
      }

      if (
        params.amount !== undefined &&
        Math.abs(Number(orderRow.total) - params.amount) > 0.01
      ) {
        throw new AppError(
          400,
          'PAYMENT_AMOUNT_MISMATCH',
          `Webhook amount ${params.amount} does not match order total ${orderRow.total}`
        );
      }

      this.db
        .prepare(
          `INSERT INTO webhook_events (event_id, event_type, order_id, processed_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(params.eventId, params.eventType, params.orderId, now);

      if (params.eventType === 'payment.succeeded') {
        const newStatus = orderRow.status === 'PLACED' ? 'ACCEPTED' : String(orderRow.status);
        this.db
          .prepare(
            `UPDATE orders SET payment_status = 'SUCCEEDED', status = ?, updated_at = ? WHERE id = ?`
          )
          .run(newStatus, now, params.orderId);
      } else if (params.eventType === 'payment.failed') {
        this.db
          .prepare(
            `UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ?`
          )
          .run(now, params.orderId);
      }

      const updated = this.db
        .prepare(`SELECT * FROM orders WHERE id = ?`)
        .get(params.orderId) as Record<string, unknown>;
      this.db.exec('COMMIT');
      return { duplicate: false, order: this.mapOrder(updated) };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async setRiderLocation(loc: RiderLocation, ttlSeconds: number): Promise<void> {
    this.geoMap.set(loc.rider_id, {
      loc: { ...loc, online: true },
      expiresAtMs: Date.now() + ttlSeconds * 1000,
    });
  }

  async getRiderLocation(riderId: string): Promise<RiderLocation | null> {
    const entry = this.geoMap.get(riderId);
    if (!entry) return null;
    if (Date.now() > entry.expiresAtMs) {
      return { ...entry.loc, online: false };
    }
    return { ...entry.loc, online: true };
  }

  async findNearestOnlineRiders(
    center: LatLng,
    radiusKm: number,
    limit = 20
  ): Promise<NearbyRider[]> {
    const now = Date.now();
    const results: NearbyRider[] = [];
    for (const [riderId, entry] of this.geoMap.entries()) {
      if (now > entry.expiresAtMs) continue; // Offline after 60s silence
      const dist = haversineKm(center, { lat: entry.loc.lat, lng: entry.loc.lng });
      if (dist <= radiusKm) {
        results.push({
          rider_id: riderId,
          distance_km: dist,
          lat: entry.loc.lat,
          lng: entry.loc.lng,
        });
      }
    }
    results.sort((a, b) => a.distance_km - b.distance_km);
    return results.slice(0, limit);
  }

  async enqueueDispatch(job: DispatchJob): Promise<void> {
    const waiter = this.queueWaiters.shift();
    if (waiter) {
      waiter(job);
    } else {
      this.queue.push(job);
    }
  }

  async dequeueDispatch(timeoutMs = 1000): Promise<DispatchJob | null> {
    const existing = this.queue.shift();
    if (existing) return existing;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.queueWaiters.indexOf(onJob);
        if (idx >= 0) this.queueWaiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);

      const onJob = (job: DispatchJob | null) => {
        clearTimeout(timer);
        resolve(job);
      };
      this.queueWaiters.push(onJob);
    });
  }

  async createOffer(offer: DispatchOffer): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO dispatch_offers (
          offer_id, order_id, rider_id, status, attempt, distance_km,
          surge_multiplier, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        offer.offer_id,
        offer.order_id,
        offer.rider_id,
        offer.status,
        offer.attempt,
        offer.distance_km,
        offer.surge_multiplier,
        offer.expires_at,
        offer.created_at
      );
  }

  async getOffer(offerId: string): Promise<DispatchOffer | null> {
    const row = this.db
      .prepare(`SELECT * FROM dispatch_offers WHERE offer_id = ?`)
      .get(offerId) as Record<string, unknown> | undefined;
    return row ? this.mapOffer(row) : null;
  }

  async getPendingOffersForRider(riderId: string): Promise<DispatchOffer[]> {
    const now = new Date().toISOString();
    const rows = this.db
      .prepare(
        `SELECT * FROM dispatch_offers
         WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?
         ORDER BY created_at ASC`
      )
      .all(riderId, now) as Record<string, unknown>[];
    return rows.map((r) => this.mapOffer(r));
  }

  async getOffersForOrder(orderId: string): Promise<DispatchOffer[]> {
    const rows = this.db
      .prepare(`SELECT * FROM dispatch_offers WHERE order_id = ? ORDER BY created_at ASC`)
      .all(orderId) as Record<string, unknown>[];
    return rows.map((r) => this.mapOffer(r));
  }

  async getExpiredPendingOffers(nowIso: string): Promise<DispatchOffer[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM dispatch_offers WHERE status = 'PENDING' AND expires_at <= ?`
      )
      .all(nowIso) as Record<string, unknown>[];
    return rows.map((r) => this.mapOffer(r));
  }

  async markOfferExpired(offerId: string): Promise<boolean> {
    const res = this.db
      .prepare(
        `UPDATE dispatch_offers SET status = 'EXPIRED'
         WHERE offer_id = ? AND status = 'PENDING'`
      )
      .run(offerId);
    return Number(res.changes) > 0;
  }

  async acceptOfferAtomic(params: {
    riderId: string;
    offerId: string;
    nowIso: string;
    etaSeconds: number | null;
  }): Promise<
    | { ok: true; order: Order; offer: DispatchOffer }
    | {
        ok: false;
        reason:
          | 'OFFER_NOT_FOUND'
          | 'OFFER_EXPIRED'
          | 'OFFER_NOT_PENDING'
          | 'ORDER_ALREADY_ASSIGNED'
          | 'RIDER_AT_CAPACITY'
          | 'ORDER_NOT_READY';
      }
  > {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const offerRow = this.db
        .prepare(`SELECT * FROM dispatch_offers WHERE offer_id = ? AND rider_id = ?`)
        .get(params.offerId, params.riderId) as Record<string, unknown> | undefined;

      if (!offerRow) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'OFFER_NOT_FOUND' };
      }

      if (String(offerRow.status) !== 'PENDING') {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          reason: String(offerRow.status) === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING',
        };
      }

      if (String(offerRow.expires_at) <= params.nowIso) {
        this.db
          .prepare(`UPDATE dispatch_offers SET status = 'EXPIRED' WHERE offer_id = ?`)
          .run(params.offerId);
        this.db.exec('COMMIT');
        return { ok: false, reason: 'OFFER_EXPIRED' };
      }

      const orderId = String(offerRow.order_id);
      const orderRow = this.db
        .prepare(`SELECT * FROM orders WHERE id = ?`)
        .get(orderId) as Record<string, unknown> | undefined;

      if (!orderRow || String(orderRow.status) !== 'READY') {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'ORDER_NOT_READY' };
      }

      if (orderRow.rider_id !== null) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'ORDER_ALREADY_ASSIGNED' };
      }

      // Atomic capacity check & increment
      const riderUpdate = this.db
        .prepare(
          `UPDATE riders SET active_orders = active_orders + 1
           WHERE id = ? AND active_orders < capacity`
        )
        .run(params.riderId);

      if (Number(riderUpdate.changes) === 0) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'RIDER_AT_CAPACITY' };
      }

      // Atomic order assignment
      const orderUpdate = this.db
        .prepare(
          `UPDATE orders SET rider_id = ?, eta_seconds = COALESCE(?, eta_seconds), updated_at = ?
           WHERE id = ? AND status = 'READY' AND rider_id IS NULL`
        )
        .run(params.riderId, params.etaSeconds, params.nowIso, orderId);

      if (Number(orderUpdate.changes) === 0) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'ORDER_ALREADY_ASSIGNED' };
      }

      this.db
        .prepare(`UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE offer_id = ?`)
        .run(params.offerId);
      this.db
        .prepare(
          `UPDATE dispatch_offers SET status = 'CANCELLED'
           WHERE order_id = ? AND offer_id != ? AND status = 'PENDING'`
        )
        .run(orderId, params.offerId);

      const finalOrder = this.db
        .prepare(`SELECT * FROM orders WHERE id = ?`)
        .get(orderId) as Record<string, unknown>;
      const finalOffer = this.db
        .prepare(`SELECT * FROM dispatch_offers WHERE offer_id = ?`)
        .get(params.offerId) as Record<string, unknown>;

      this.db.exec('COMMIT');
      return {
        ok: true,
        order: this.mapOrder(finalOrder),
        offer: this.mapOffer(finalOffer),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async assignBatchOrderAtomic(params: {
    riderId: string;
    orderId: string;
    batchId: string;
    etaSeconds: number | null;
  }): Promise<Order | null> {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const riderUpdate = this.db
        .prepare(
          `UPDATE riders SET active_orders = active_orders + 1
           WHERE id = ? AND active_orders < capacity`
        )
        .run(params.riderId);

      if (Number(riderUpdate.changes) === 0) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const orderUpdate = this.db
        .prepare(
          `UPDATE orders SET rider_id = ?, batch_id = ?, eta_seconds = COALESCE(?, eta_seconds), updated_at = ?
           WHERE id = ? AND status = 'READY' AND rider_id IS NULL`
        )
        .run(params.riderId, params.batchId, params.etaSeconds, now, params.orderId);

      if (Number(orderUpdate.changes) === 0) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const updated = this.db
        .prepare(`SELECT * FROM orders WHERE id = ?`)
        .get(params.orderId) as Record<string, unknown>;
      this.db.exec('COMMIT');
      return this.mapOrder(updated);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async publishTrackingEvent(event: TrackingEvent): Promise<void> {
    this.emitter.emit(`order:${event.order_id}`, event);
  }

  subscribeTrackingEvents(
    orderId: string,
    handler: (event: TrackingEvent) => void
  ): () => void {
    const channel = `order:${orderId}`;
    this.emitter.on(channel, handler);
    return () => {
      this.emitter.off(channel, handler);
    };
  }
}
