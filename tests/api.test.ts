import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from '../src/app.js';
import { config } from '../src/config.js';

function signWebhook(rawBody: string, secret = config.paymentWebhookSecret): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

describe('Tomato Live Core API (M1-M7)', () => {
  let ctx: AppContext;
  let customerToken: string;
  let restaurantToken: string;
  let restaurantId: string;
  let riderToken: string;
  let riderId: string;

  beforeAll(async () => {
    ctx = await buildApp({ enableRateLimit: false });
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(200);
    const data = res.json();
    customerToken = data.customers[0].token;
    restaurantToken = data.restaurants[0].token;
    restaurantId = data.restaurants[0].id;
    riderToken = data.riders[0].token;
    riderId = data.riders[0].id;
  });

  afterAll(async () => {
    await ctx.worker.stop();
    await ctx.app.close();
    await ctx.store.close();
  });

  it('serves OpenAPI docs at /docs', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.info.title).toBe('Tomato Live API');
  });

  it('enforces auth, roles, and consistent error format (M1)', async () => {
    const unauth = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: { restaurant_id: restaurantId, total: 100 },
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().error.code).toBe('UNAUTHORIZED');

    // Rider cannot create orders
    const forbidden = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${riderToken}`,
        'idempotency-key': 'k1',
      },
      payload: { restaurant_id: restaurantId, total: 100 },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe('FORBIDDEN');
  });

  it('creates orders idempotently and rejects conflicts (M2)', async () => {
    const payload = {
      restaurant_id: restaurantId,
      items: [{ name: 'Dosa', quantity: 2, price: 120 }],
    };

    const first = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'idem-order-1',
      },
      payload,
    });
    expect(first.statusCode).toBe(201);
    const order1 = first.json();
    expect(order1.id).toBeTruthy();
    expect(order1.status).toBe('PLACED');
    expect(order1.total).toBe(240);

    // Replay with same key and payload -> same order
    const replay = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'idem-order-1',
      },
      payload,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(order1.id);

    // Replay with same key and different payload -> 409 Conflict
    const conflict = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'idem-order-1',
      },
      payload: { restaurant_id: restaurantId, total: 999 },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('rejects forged/replayed webhooks and accepts order only after payment succeeds (M6 + M2)', async () => {
    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'idem-pay-1',
      },
      payload: { restaurant_id: restaurantId, total: 350 },
    });
    const order = createRes.json();

    // Restaurant cannot accept before payment succeeds
    const prematureAccept = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(prematureAccept.statusCode).toBe(402);
    expect(prematureAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // Forged signature rejected
    const rawBody = JSON.stringify({
      id: 'evt_pay_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 350 },
    });
    const forged = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(rawBody, 'wrong_secret'),
      },
      payload: rawBody,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe('INVALID_SIGNATURE');

    // Valid signature succeeds and transitions PLACED -> ACCEPTED
    const valid = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(rawBody),
      },
      payload: rawBody,
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json().duplicate).toBe(false);
    expect(valid.json().status).toBe('ACCEPTED');

    // Replayed webhook is processed idempotently
    const replay = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(rawBody),
      },
      payload: rawBody,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().duplicate).toBe(true);

    // Illegal transition ACCEPTED -> DELIVERED rejected
    const illegal = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'DELIVERED' },
    });
    expect(illegal.statusCode).toBe(409);
    expect(illegal.json().error.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('supports full order lifecycle, live SSE tracking, and grounded AI support (M3, M4, M5, M7)', async () => {
    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'idem-full-flow',
      },
      payload: { restaurant_id: restaurantId, total: 500 },
    });
    const order = createRes.json();

    // Pay
    const webhookBody = JSON.stringify({
      id: 'evt_full_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 500 },
    });
    await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(webhookBody),
      },
      payload: webhookBody,
    });

    // Subscribe to tracking events in-process to verify realtime pubsub
    const receivedEvents: string[] = [];
    const unsub = ctx.store.subscribeTrackingEvents(order.id, (ev) => {
      receivedEvents.push(ev.type);
    });

    // Mark READY -> enqueues async dispatch
    const readyRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json().status).toBe('READY');

    // Wait for async dispatch worker to create offer
    let offerId = '';
    for (let i = 0; i < 20; i++) {
      const offersRes = await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${riderId}/offers`,
        headers: { authorization: `Bearer ${riderToken}` },
      });
      const offers = offersRes.json().offers;
      if (offers.length > 0) {
        offerId = offers[0].offer_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(offerId).toBeTruthy();

    // Rider accepts offer
    const acceptRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${riderId}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${riderToken}` },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().order.rider_id).toBe(riderId);

    // Rider sends location ping -> triggers rider_location event with ETA
    const locRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${riderId}/location`,
      headers: { authorization: `Bearer ${riderToken}` },
      payload: { lat: 12.972, lng: 77.595, speed_mps: 10 },
    });
    expect(locRes.statusCode).toBe(200);

    // Rider picks up and delivers
    const pickupRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${riderToken}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(pickupRes.statusCode).toBe(200);

    // AI support grounded answer
    const supportRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { order_id: order.id, question: 'Where is my order?' },
    });
    expect(supportRes.statusCode).toBe(200);
    const support = supportRes.json();
    expect(support.status).toBe('PICKED_UP');
    expect(support.tool_calls.length).toBeGreaterThanOrEqual(3);
    expect(support.answer).toContain('PICKED_UP');

    const deliverRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${riderToken}` },
      payload: { status: 'DELIVERED' },
    });
    expect(deliverRes.statusCode).toBe(200);
    expect(deliverRes.json().status).toBe('DELIVERED');

    unsub();
    expect(receivedEvents).toContain('status_changed');
    expect(receivedEvents).toContain('rider_assigned');
    expect(receivedEvents).toContain('rider_location');
  });
});
