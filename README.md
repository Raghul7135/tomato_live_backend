# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency food delivery dispatch, rider location ingestion, live SSE tracking, payment webhook processing, and grounded AI support backend.

## Architecture

- **API Gateway (Fastify + Zod + OpenAPI `/docs`)**: Role-based JWT auth (`customer`, `restaurant`, `rider`, `admin`), strict input validation, token-bucket rate limiting, and a single consistent error envelope (`{ error: { code, message, details, request_id } }`).
- **Order State Machine**: Enforces `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` (with role-gated cancellation rules). Order creation requires `Idempotency-Key` and rejects payload mismatches with `409 Conflict`.
- **Location Store**: Ingests 5-second rider GPS pings into **Redis GEO** (`GEOADD` / `GEOSEARCH`) with a **60-second TTL** (`rider:online:<id>`) so silent riders automatically go offline. (Falls back to an in-memory Geo+TTL engine + `node:sqlite` when `DATABASE_URL`/`REDIS_URL` are unset).
- **Async Dispatch Worker**: Driven by a queue (`RPUSH`/`BLPOP` in Redis), **never** inside the HTTP request. When an order becomes `READY`, it enqueues a dispatch job, finds the nearest online rider with available capacity, sends a 30-second offer, and sweeps expired offers to move on to the next rider.
- **Realtime Tracking Gateway**: `GET /api/orders/:id/track` streams **Server-Sent Events (SSE)** (`snapshot`, `status_changed`, `rider_assigned`, `rider_location`, `order_cancelled`) with live Haversine-based ETA updates.
- **Payments Webhook**: `POST /api/payments/webhook` verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` with `timingSafeEqual`, processes events idempotently, and transitions `PLACED -> ACCEPTED` only upon `payment.succeeded`.
- **AI Support (`POST /api/support/ask`)**: Uses explicit tool calls (`get_order`, `get_dispatch_offers`, `get_rider_location`, `classify_delay`) to answer customer questions strictly from live order state without inventing statuses, and classifies ops delay reasons (`AWAITING_PAYMENT`, `RESTAURANT_PREP_DELAY`, `NO_RIDERS_AVAILABLE`, `DISPATCH_OFFER_TIMEOUT`, `RIDER_EN_ROUTE_DELAY`).
- **Bonus Features**:
  - **Route Batching**: Automatically batches compatible `READY` orders from the same restaurant & nearby dropoff onto an active rider with remaining capacity.
  - **Surge-Aware Assignment**: Computes local demand-to-supply surge multipliers (`1.0x`, `1.25x`, `1.5x`) on orders and dispatch offers.
  - **Rate Limiting**: Token-bucket rate limiter returning `429` with `Retry-After` and `X-RateLimit-Remaining`.

## Walkthrough Design Notes

1. **How double assignment is prevented**:
   Offer acceptance (`acceptOfferAtomic`) runs inside an atomic database transaction (`BEGIN` + `SELECT ... FOR UPDATE` in Postgres, `BEGIN IMMEDIATE` in SQLite). It atomically increments `riders.active_orders` only `WHERE active_orders < capacity`, and updates `orders.rider_id` only `WHERE status = 'READY' AND rider_id IS NULL`. Concurrent riders racing on the same order or the same rider exceeding capacity receive `409 ORDER_ALREADY_ASSIGNED` or `409 RIDER_AT_CAPACITY`.
2. **What happens when a rider accepts after the 30s timeout**:
   The offer has an `expires_at` timestamp (`created_at + 30s`). A background sweeper marks expired `PENDING` offers as `EXPIRED` and re-enqueues the order excluding that rider so it moves to the next nearest rider. If the slow rider calls `/accept` after `expires_at`, `acceptOfferAtomic` detects `expires_at <= now` (or `status === 'EXPIRED'`), marks it expired, and returns `409 OFFER_EXPIRED`.
3. **How location writes scale**:
   Location pings (`POST /api/riders/:id/location`) bypass PostgreSQL entirely and write only to Redis (`GEOADD` + `SET EX 60` in a single pipeline). Live tracking fans out over Redis Pub/Sub only for riders currently assigned to active orders.

## Quick Start

### Local (Zero-Dependency Mode)
```bash
npm install
npm run dev
# OpenAPI docs: http://localhost:3000/docs
```

### Docker Compose (Postgres + Redis)
```bash
docker compose up --build
```

### Run Tests & Simulator
```bash
npm test
npm run simulate
```
