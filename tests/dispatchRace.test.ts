import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from '../src/app.js';
import { config } from '../src/config.js';

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', config.paymentWebhookSecret)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  return `t=${t},v1=${v1}`;
}

describe('Dispatch Races, Capacity, and Offer Timeout (G1)', () => {
  let ctx: AppContext;

  beforeAll(async () => {
    ctx = await buildApp({
      enableRateLimit: false,
      offerTtlSeconds: 2, // Fast 2s timeout for testing expiry & fallback
    });
  });

  afterAll(async () => {
    await ctx.worker.stop();
    await ctx.app.close();
    await ctx.store.close();
  });

  it('rejects late offer acceptance after timeout and moves offer to next rider', async () => {
    const actors = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 13.01, lng: 77.61 },
          rider_capacity: 1,
        },
      })
    ).json();

    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const [rider1, rider2] = actors.riders;

    const order = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${customer.token}`,
          'idempotency-key': `timeout-${randomUUID()}`,
        },
        payload: { restaurant_id: restaurant.id, total: 200 },
      })
    ).json();

    const webhookBody = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 200 },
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

    await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'READY' },
    });

    // Wait for first offer to land on one of the two riders
    let firstRider = rider1;
    let firstOfferId = '';
    for (let i = 0; i < 20; i++) {
      for (const r of [rider1, rider2]) {
        const res = await ctx.app.inject({
          method: 'GET',
          url: `/api/riders/${r.id}/offers`,
          headers: { authorization: `Bearer ${r.token}` },
        });
        const offers = res.json().offers;
        if (offers.length > 0) {
          firstRider = r;
          firstOfferId = offers[0].offer_id;
          break;
        }
      }
      if (firstOfferId) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(firstOfferId).toBeTruthy();

    // Wait > 2s for offer to expire and sweeper to re-dispatch to the other rider
    await new Promise((r) => setTimeout(r, 2600));

    // Late accept by firstRider must fail with 409 OFFER_EXPIRED
    const lateAccept = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${firstRider.id}/offers/${firstOfferId}/accept`,
      headers: { authorization: `Bearer ${firstRider.token}` },
    });
    expect(lateAccept.statusCode).toBe(409);
    expect(lateAccept.json().error.code).toBe('OFFER_EXPIRED');

    // Other rider should now have a pending offer
    const secondRider = firstRider.id === rider1.id ? rider2 : rider1;
    let secondOfferId = '';
    for (let i = 0; i < 20; i++) {
      const res = await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${secondRider.id}/offers`,
        headers: { authorization: `Bearer ${secondRider.token}` },
      });
      const offers = res.json().offers;
      if (offers.length > 0) {
        secondOfferId = offers[0].offer_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(secondOfferId).toBeTruthy();
  });

  it('prevents double assignment and respects rider capacity under parallel accept races', async () => {
    const actors = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 13.05, lng: 77.65 },
          rider_capacity: 1,
        },
      })
    ).json();

    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    // Create 2 orders and manually create 2 offers for the same rider (capacity = 1)
    const orderIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const order = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${customer.token}`,
            'idempotency-key': `race-${i}-${randomUUID()}`,
          },
          payload: { restaurant_id: restaurant.id, total: 150 },
        })
      ).json();
      orderIds.push(order.id);

      const webhookBody = JSON.stringify({
        id: `evt_race_${i}_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 150 },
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

      await ctx.store.updateOrderStatus({ orderId: order.id, status: 'READY' });
    }

    const expiresAt = new Date(Date.now() + 30000).toISOString();
    const createdAt = new Date().toISOString();
    const offerA = `off_race_a_${randomUUID().slice(0, 8)}`;
    const offerB = `off_race_b_${randomUUID().slice(0, 8)}`;

    await ctx.store.createOffer({
      offer_id: offerA,
      order_id: orderIds[0],
      rider_id: rider.id,
      status: 'PENDING',
      attempt: 1,
      distance_km: 0.1,
      surge_multiplier: 1,
      expires_at: expiresAt,
      created_at: createdAt,
    });
    await ctx.store.createOffer({
      offer_id: offerB,
      order_id: orderIds[1],
      rider_id: rider.id,
      status: 'PENDING',
      attempt: 1,
      distance_km: 0.1,
      surge_multiplier: 1,
      expires_at: expiresAt,
      created_at: createdAt,
    });

    // Race both accept calls concurrently!
    const [resA, resB] = await Promise.all([
      ctx.app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offerA}/accept`,
        headers: { authorization: `Bearer ${rider.token}` },
      }),
      ctx.app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offerB}/accept`,
        headers: { authorization: `Bearer ${rider.token}` },
      }),
    ]);

    const statuses = [resA.statusCode, resB.statusCode].sort();
    expect(statuses).toEqual([200, 409]);
    const failed = resA.statusCode === 409 ? resA : resB;
    expect(failed.json().error.code).toBe('RIDER_AT_CAPACITY');
  });
});
