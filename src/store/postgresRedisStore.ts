import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { AppError } from '../errors.js';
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

const RIDER_GEO_KEY = 'riders:geo';
const DISPATCH_QUEUE_KEY = 'dispatch:queue';

export class PostgresRedisStore implements IStore {
  private pool: Pool;
  private redis: Redis;
  private redisBlocking: Redis;
  private redisSub: Redis;
  private emitter = new EventEmitter();

  constructor(databaseUrl: string, redisUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 30 });
    this.redis = new Redis(redisUrl);
    this.redisBlocking = new Redis(redisUrl);
    this.redisSub = new Redis(redisUrl);
    this.emitter.setMaxListeners(1000);
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS riders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL DEFAULT 2,
        active_orders INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS restaurants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS customers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        restaurant_id TEXT NOT NULL,
        rider_id TEXT,
        status TEXT NOT NULL,
        payment_status TEXT NOT NULL,
        items_json JSONB NOT NULL,
        total DOUBLE PRECISION NOT NULL,
        pickup_lat DOUBLE PRECISION NOT NULL,
        pickup_lng DOUBLE PRECISION NOT NULL,
        dropoff_lat DOUBLE PRECISION NOT NULL,
        dropoff_lng DOUBLE PRECISION NOT NULL,
        eta_seconds INTEGER,
        surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.0,
        batch_id TEXT,
        ready_at TIMESTAMPTZ,
        picked_up_at TIMESTAMPTZ,
        delivered_at TIMESTAMPTZ,
        cancelled_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        customer_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        order_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (customer_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        order_id TEXT NOT NULL,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS dispatch_offers (
        offer_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        rider_id TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        distance_km DOUBLE PRECISION NOT NULL,
        surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.0,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON dispatch_offers(rider_id, status);
      CREATE INDEX IF NOT EXISTS idx_offers_order_status ON dispatch_offers(order_id, status);
      CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders(rider_id, status);
    `);

    await this.redisSub.psubscribe('tracking:*');
    this.redisSub.on('pmessage', (_pattern, channel, message) => {
      try {
        const event = JSON.parse(message) as TrackingEvent;
        this.emitter.emit(channel, event);
      } catch {
        // Ignore malformed pubsub messages
      }
    });
  }

  async close(): Promise<void> {
    await this.redisSub.quit();
    await this.redisBlocking.quit();
    await this.redis.quit();
    await this.pool.end();
  }

  private mapOrder(row: Record<string, unknown>): Order {
    return {
      id: String(row.id),
      customer_id: String(row.customer_id),
      restaurant_id: String(row.restaurant_id),
      rider_id: row.rider_id ? String(row.rider_id) : null,
      status: String(row.status) as OrderStatus,
      payment_status: String(row.payment_status) as PaymentStatus,
      items:
        typeof row.items_json === 'string'
          ? JSON.parse(row.items_json)
          : (row.items_json as Order['items']),
      total: Number(row.total),
      pickup_location: { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) },
      dropoff_location: { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) },
      eta_seconds: row.eta_seconds !== null && row.eta_seconds !== undefined ? Number(row.eta_seconds) : null,
      surge_multiplier: Number(row.surge_multiplier ?? 1),
      batch_id: row.batch_id ? String(row.batch_id) : null,
      ready_at: row.ready_at ? new Date(String(row.ready_at)).toISOString() : null,
      picked_up_at: row.picked_up_at ? new Date(String(row.picked_up_at)).toISOString() : null,
      delivered_at: row.delivered_at ? new Date(String(row.delivered_at)).toISOString() : null,
      cancelled_at: row.cancelled_at ? new Date(String(row.cancelled_at)).toISOString() : null,
      created_at: new Date(String(row.created_at)).toISOString(),
      updated_at: new Date(String(row.updated_at)).toISOString(),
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
      expires_at: new Date(String(row.expires_at)).toISOString(),
      created_at: new Date(String(row.created_at)).toISOString(),
    };
  }

  async createRider(rider: Rider): Promise<void> {
    await this.pool.query(
      `INSERT INTO riders (id, name, capacity, active_orders, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, capacity = EXCLUDED.capacity`,
      [rider.id, rider.name, rider.capacity, rider.active_orders, rider.created_at]
    );
  }

  async getRider(id: string): Promise<Rider | null> {
    const res = await this.pool.query(`SELECT * FROM riders WHERE id = $1`, [id]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      name: r.name,
      capacity: Number(r.capacity),
      active_orders: Number(r.active_orders),
      created_at: new Date(r.created_at).toISOString(),
    };
  }

  async createRestaurant(restaurant: Restaurant): Promise<void> {
    await this.pool.query(
      `INSERT INTO restaurants (id, name, lat, lng, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, lat = EXCLUDED.lat, lng = EXCLUDED.lng`,
      [restaurant.id, restaurant.name, restaurant.lat, restaurant.lng, restaurant.created_at]
    );
  }

  async getRestaurant(id: string): Promise<Restaurant | null> {
    const res = await this.pool.query(`SELECT * FROM restaurants WHERE id = $1`, [id]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      name: r.name,
      lat: Number(r.lat),
      lng: Number(r.lng),
      created_at: new Date(r.created_at).toISOString(),
    };
  }

  async createCustomer(customer: Customer): Promise<void> {
    await this.pool.query(
      `INSERT INTO customers (id, name, created_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
      [customer.id, customer.name, customer.created_at]
    );
  }

  async getCustomer(id: string): Promise<Customer | null> {
    const res = await this.pool.query(`SELECT * FROM customers WHERE id = $1`, [id]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      name: r.name,
      created_at: new Date(r.created_at).toISOString(),
    };
  }

  async createOrderIdempotent(
    input: CreateOrderInput
  ): Promise<{ order: Order; created: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(
        `SELECT request_hash, order_id FROM idempotency_keys
         WHERE customer_id = $1 AND idempotency_key = $2 FOR UPDATE`,
        [input.customer_id, input.idempotency_key]
      );

      if (existing.rowCount && existing.rowCount > 0) {
        const row = existing.rows[0];
        if (row.request_hash !== input.request_hash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key already used with a different request payload'
          );
        }
        const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1`, [row.order_id]);
        await client.query('COMMIT');
        return { order: this.mapOrder(orderRes.rows[0]), created: false };
      }

      const orderRes = await client.query(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, rider_id, status, payment_status,
          items_json, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
          eta_seconds, surge_multiplier
        ) VALUES ($1, $2, $3, NULL, 'PLACED', 'PENDING', $4::jsonb, $5, $6, $7, $8, $9, $10, $11)
        RETURNING *`,
        [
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
        ]
      );

      await client.query(
        `INSERT INTO idempotency_keys (customer_id, idempotency_key, request_hash, order_id)
         VALUES ($1, $2, $3, $4)`,
        [input.customer_id, input.idempotency_key, input.request_hash, input.id]
      );

      await client.query('COMMIT');
      return { order: this.mapOrder(orderRes.rows[0]), created: true };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getOrder(id: string): Promise<Order | null> {
    const res = await this.pool.query(`SELECT * FROM orders WHERE id = $1`, [id]);
    return res.rowCount ? this.mapOrder(res.rows[0]) : null;
  }

  async updateOrderStatus(params: {
    orderId: string;
    status: OrderStatus;
    paymentStatus?: PaymentStatus;
    etaSeconds?: number | null;
    releaseRider?: boolean;
  }): Promise<Order> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
        params.orderId,
      ]);
      if (!cur.rowCount) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${params.orderId} not found`);
      }

      const riderId = cur.rows[0].rider_id as string | null;
      const updated = await client.query(
        `UPDATE orders SET
          status = $1,
          payment_status = COALESCE($2, payment_status),
          eta_seconds = COALESCE($3, eta_seconds),
          ready_at = CASE WHEN $1 = 'READY' AND ready_at IS NULL THEN NOW() ELSE ready_at END,
          picked_up_at = CASE WHEN $1 = 'PICKED_UP' AND picked_up_at IS NULL THEN NOW() ELSE picked_up_at END,
          delivered_at = CASE WHEN $1 = 'DELIVERED' AND delivered_at IS NULL THEN NOW() ELSE delivered_at END,
          cancelled_at = CASE WHEN $1 = 'CANCELLED' AND cancelled_at IS NULL THEN NOW() ELSE cancelled_at END,
          updated_at = NOW()
        WHERE id = $4
        RETURNING *`,
        [
          params.status,
          params.paymentStatus ?? null,
          params.etaSeconds !== undefined ? params.etaSeconds : null,
          params.orderId,
        ]
      );

      if (params.releaseRider && riderId) {
        await client.query(
          `UPDATE riders SET active_orders = GREATEST(0, active_orders - 1) WHERE id = $1`,
          [riderId]
        );
      }

      if (params.status === 'CANCELLED') {
        await client.query(
          `UPDATE dispatch_offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING'`,
          [params.orderId]
        );
      }

      await client.query('COMMIT');
      return this.mapOrder(updated.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getActiveOrdersByRider(riderId: string): Promise<Order[]> {
    const res = await this.pool.query(
      `SELECT * FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [riderId]
    );
    return res.rows.map((r) => this.mapOrder(r));
  }

  async countRecentOrdersNear(
    location: LatLng,
    radiusKm: number,
    windowSeconds: number
  ): Promise<number> {
    const degDelta = radiusKm / 111;
    const res = await this.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM orders
       WHERE created_at >= NOW() - ($1 || ' seconds')::interval
         AND pickup_lat BETWEEN $2 AND $3
         AND pickup_lng BETWEEN $4 AND $5`,
      [
        windowSeconds,
        location.lat - degDelta,
        location.lat + degDelta,
        location.lng - degDelta,
        location.lng + degDelta,
      ]
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async processPaymentWebhookIdempotent(params: {
    eventId: string;
    eventType: string;
    orderId: string;
    amount?: number;
  }): Promise<{ duplicate: boolean; order: Order | null }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(
        `SELECT event_id FROM webhook_events WHERE event_id = $1 FOR UPDATE`,
        [params.eventId]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        const ord = await client.query(`SELECT * FROM orders WHERE id = $1`, [params.orderId]);
        await client.query('COMMIT');
        return { duplicate: true, order: ord.rowCount ? this.mapOrder(ord.rows[0]) : null };
      }

      const ordRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
        params.orderId,
      ]);
      if (!ordRes.rowCount) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${params.orderId} not found`);
      }

      const ordRow = ordRes.rows[0];
      if (params.amount !== undefined && Math.abs(Number(ordRow.total) - params.amount) > 0.01) {
        throw new AppError(
          400,
          'PAYMENT_AMOUNT_MISMATCH',
          `Webhook amount ${params.amount} does not match order total ${ordRow.total}`
        );
      }

      await client.query(
        `INSERT INTO webhook_events (event_id, event_type, order_id) VALUES ($1, $2, $3)`,
        [params.eventId, params.eventType, params.orderId]
      );

      let updatedRow = ordRow;
      if (params.eventType === 'payment.succeeded') {
        const newStatus = ordRow.status === 'PLACED' ? 'ACCEPTED' : ordRow.status;
        const up = await client.query(
          `UPDATE orders SET payment_status = 'SUCCEEDED', status = $1, updated_at = NOW()
           WHERE id = $2 RETURNING *`,
          [newStatus, params.orderId]
        );
        updatedRow = up.rows[0];
      } else if (params.eventType === 'payment.failed') {
        const up = await client.query(
          `UPDATE orders SET payment_status = 'FAILED', updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [params.orderId]
        );
        updatedRow = up.rows[0];
      }

      await client.query('COMMIT');
      return { duplicate: false, order: this.mapOrder(updatedRow) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async setRiderLocation(loc: RiderLocation, ttlSeconds: number): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.geoadd(RIDER_GEO_KEY, loc.lng, loc.lat, loc.rider_id);
    pipeline.set(`rider:online:${loc.rider_id}`, '1', 'EX', ttlSeconds);
    pipeline.set(
      `rider:meta:${loc.rider_id}`,
      JSON.stringify({ ...loc, online: true }),
      'EX',
      ttlSeconds * 5
    );
    await pipeline.exec();
  }

  async getRiderLocation(riderId: string): Promise<RiderLocation | null> {
    const [metaRaw, onlineFlag] = await Promise.all([
      this.redis.get(`rider:meta:${riderId}`),
      this.redis.get(`rider:online:${riderId}`),
    ]);
    if (!metaRaw) return null;
    const parsed = JSON.parse(metaRaw) as RiderLocation;
    return { ...parsed, online: onlineFlag === '1' };
  }

  async findNearestOnlineRiders(
    center: LatLng,
    radiusKm: number,
    limit = 20
  ): Promise<NearbyRider[]> {
    const raw = (await this.redis.call(
      'GEOSEARCH',
      RIDER_GEO_KEY,
      'FROMLONLAT',
      String(center.lng),
      String(center.lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'WITHDIST',
      'WITHCOORD',
      'ASC',
      'COUNT',
      String(limit * 2)
    )) as Array<[string, string, [string, string]]>;

    if (!raw || raw.length === 0) return [];

    const onlineChecks = await Promise.all(
      raw.map((item) => this.redis.get(`rider:online:${item[0]}`))
    );

    const results: NearbyRider[] = [];
    for (let i = 0; i < raw.length; i++) {
      if (onlineChecks[i] !== '1') continue;
      const [riderId, distStr, [lngStr, latStr]] = raw[i];
      results.push({
        rider_id: riderId,
        distance_km: Number(distStr),
        lat: Number(latStr),
        lng: Number(lngStr),
      });
      if (results.length >= limit) break;
    }
    return results;
  }

  async enqueueDispatch(job: DispatchJob): Promise<void> {
    await this.redis.rpush(DISPATCH_QUEUE_KEY, JSON.stringify(job));
  }

  async dequeueDispatch(timeoutMs = 1000): Promise<DispatchJob | null> {
    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const res = await this.redisBlocking.blpop(DISPATCH_QUEUE_KEY, timeoutSec);
    if (!res) return null;
    return JSON.parse(res[1]) as DispatchJob;
  }

  async createOffer(offer: DispatchOffer): Promise<void> {
    await this.pool.query(
      `INSERT INTO dispatch_offers (
        offer_id, order_id, rider_id, status, attempt, distance_km,
        surge_multiplier, expires_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        offer.offer_id,
        offer.order_id,
        offer.rider_id,
        offer.status,
        offer.attempt,
        offer.distance_km,
        offer.surge_multiplier,
        offer.expires_at,
        offer.created_at,
      ]
    );
  }

  async getOffer(offerId: string): Promise<DispatchOffer | null> {
    const res = await this.pool.query(`SELECT * FROM dispatch_offers WHERE offer_id = $1`, [
      offerId,
    ]);
    return res.rowCount ? this.mapOffer(res.rows[0]) : null;
  }

  async getPendingOffersForRider(riderId: string): Promise<DispatchOffer[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
       ORDER BY created_at ASC`,
      [riderId]
    );
    return res.rows.map((r) => this.mapOffer(r));
  }

  async getOffersForOrder(orderId: string): Promise<DispatchOffer[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_offers WHERE order_id = $1 ORDER BY created_at ASC`,
      [orderId]
    );
    return res.rows.map((r) => this.mapOffer(r));
  }

  async getExpiredPendingOffers(nowIso: string): Promise<DispatchOffer[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_offers WHERE status = 'PENDING' AND expires_at <= $1`,
      [nowIso]
    );
    return res.rows.map((r) => this.mapOffer(r));
  }

  async markOfferExpired(offerId: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE dispatch_offers SET status = 'EXPIRED'
       WHERE offer_id = $1 AND status = 'PENDING'`,
      [offerId]
    );
    return (res.rowCount ?? 0) > 0;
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
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const offerRes = await client.query(
        `SELECT * FROM dispatch_offers WHERE offer_id = $1 AND rider_id = $2 FOR UPDATE`,
        [params.offerId, params.riderId]
      );
      if (!offerRes.rowCount) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'OFFER_NOT_FOUND' };
      }

      const offerRow = offerRes.rows[0];
      if (offerRow.status !== 'PENDING') {
        await client.query('ROLLBACK');
        return {
          ok: false,
          reason: offerRow.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING',
        };
      }

      if (new Date(offerRow.expires_at).toISOString() <= params.nowIso) {
        await client.query(`UPDATE dispatch_offers SET status = 'EXPIRED' WHERE offer_id = $1`, [
          params.offerId,
        ]);
        await client.query('COMMIT');
        return { ok: false, reason: 'OFFER_EXPIRED' };
      }

      const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
        offerRow.order_id,
      ]);
      if (!orderRes.rowCount || orderRes.rows[0].status !== 'READY') {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'ORDER_NOT_READY' };
      }
      if (orderRes.rows[0].rider_id !== null) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'ORDER_ALREADY_ASSIGNED' };
      }

      const riderUp = await client.query(
        `UPDATE riders SET active_orders = active_orders + 1
         WHERE id = $1 AND active_orders < capacity`,
        [params.riderId]
      );
      if (!riderUp.rowCount) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'RIDER_AT_CAPACITY' };
      }

      const orderUp = await client.query(
        `UPDATE orders SET rider_id = $1, eta_seconds = COALESCE($2, eta_seconds), updated_at = NOW()
         WHERE id = $3 AND status = 'READY' AND rider_id IS NULL
         RETURNING *`,
        [params.riderId, params.etaSeconds, offerRow.order_id]
      );
      if (!orderUp.rowCount) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'ORDER_ALREADY_ASSIGNED' };
      }

      const offerUp = await client.query(
        `UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE offer_id = $1 RETURNING *`,
        [params.offerId]
      );
      await client.query(
        `UPDATE dispatch_offers SET status = 'CANCELLED'
         WHERE order_id = $1 AND offer_id != $2 AND status = 'PENDING'`,
        [offerRow.order_id, params.offerId]
      );

      await client.query('COMMIT');
      return {
        ok: true,
        order: this.mapOrder(orderUp.rows[0]),
        offer: this.mapOffer(offerUp.rows[0]),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async assignBatchOrderAtomic(params: {
    riderId: string;
    orderId: string;
    batchId: string;
    etaSeconds: number | null;
  }): Promise<Order | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const riderUp = await client.query(
        `UPDATE riders SET active_orders = active_orders + 1
         WHERE id = $1 AND active_orders < capacity`,
        [params.riderId]
      );
      if (!riderUp.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }

      const orderUp = await client.query(
        `UPDATE orders SET rider_id = $1, batch_id = $2, eta_seconds = COALESCE($3, eta_seconds), updated_at = NOW()
         WHERE id = $4 AND status = 'READY' AND rider_id IS NULL
         RETURNING *`,
        [params.riderId, params.batchId, params.etaSeconds, params.orderId]
      );
      if (!orderUp.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }

      await client.query('COMMIT');
      return this.mapOrder(orderUp.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async publishTrackingEvent(event: TrackingEvent): Promise<void> {
    await this.redis.publish(`tracking:${event.order_id}`, JSON.stringify(event));
  }

  subscribeTrackingEvents(
    orderId: string,
    handler: (event: TrackingEvent) => void
  ): () => void {
    const channel = `tracking:${orderId}`;
    this.emitter.on(channel, handler);
    return () => {
      this.emitter.off(channel, handler);
    };
  }
}
