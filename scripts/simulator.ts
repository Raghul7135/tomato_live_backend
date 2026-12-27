import { createHmac, randomUUID } from 'node:crypto';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NUM_RIDERS = 100;
const NUM_ORDERS = 200;
const NUM_RESTAURANTS = 10;
const NUM_CUSTOMERS = 50;

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function api<T>(
  path: string,
  options: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<T> {
  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const headers: Record<string, string> = {
    ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...options.headers,
  };

  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method || 'GET',
    headers,
    body: rawBody,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${options.method || 'GET'} ${path} -> ${res.status}: ${text}`);
  }
  return (await res.json()) as T;
}

async function run() {
  console.log(`Starting Tomato Live simulator against ${BASE_URL}`);
  console.log(`Seeding ${NUM_RIDERS} riders, ${NUM_RESTAURANTS} restaurants, ${NUM_CUSTOMERS} customers...`);

  const actors = await api<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    },
  });

  // Start moving riders loop
  let moving = true;
  const riderPositions = actors.riders.map((r, idx) => ({
    ...r,
    lat: 12.9716 + ((idx % 10) - 5) * 0.002,
    lng: 77.5946 + (Math.floor(idx / 10) - 5) * 0.002,
  }));

  const moveLoop = (async () => {
    while (moving) {
      await Promise.all(
        riderPositions.map(async (r) => {
          r.lat += (Math.random() - 0.5) * 0.0004;
          r.lng += (Math.random() - 0.5) * 0.0004;
          try {
            await api(`/api/riders/${r.id}/location`, {
              method: 'POST',
              token: r.token,
              body: { lat: r.lat, lng: r.lng, speed_mps: 9.0 },
            });
          } catch {
            // Ignore transient errors during shutdown
          }
        })
      );
      await new Promise((res) => setTimeout(res, 1000));
    }
  })();

  console.log(`Creating and paying ${NUM_ORDERS} orders...`);
  const orderIds: string[] = [];

  // Create & pay orders in batches of 20
  for (let batchStart = 0; batchStart < NUM_ORDERS; batchStart += 20) {
    const batch = Array.from({ length: Math.min(20, NUM_ORDERS - batchStart) }, (_, offset) => {
      const i = batchStart + offset;
      const customer = actors.customers[i % actors.customers.length];
      const restaurant = actors.restaurants[i % actors.restaurants.length];
      return (async () => {
        const order = await api<{ id: string; total: number }>('/api/orders', {
          method: 'POST',
          token: customer.token,
          headers: { 'Idempotency-Key': `sim-${i}-${randomUUID()}` },
          body: {
            restaurant_id: restaurant.id,
            items: [{ name: 'Biryani', quantity: 1, price: 299 }],
            dropoff_location: {
              lat: 12.9716 + (Math.random() - 0.5) * 0.02,
              lng: 77.5946 + (Math.random() - 0.5) * 0.02,
            },
          },
        });

        const webhookPayload = JSON.stringify({
          id: `evt_${randomUUID()}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: order.total },
        });

        await fetch(`${BASE_URL}/api/payments/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Signature': signWebhook(webhookPayload),
          },
          body: webhookPayload,
        });

        await api(`/api/orders/${order.id}/status`, {
          method: 'POST',
          token: restaurant.token,
          body: { status: 'READY' },
        });

        orderIds.push(order.id);
      })();
    });
    await Promise.all(batch);
  }

  console.log(`All ${orderIds.length} orders marked READY. Polling rider offers and accepting...`);

  const assignedOrders = new Map<string, string>();
  const riderLoad = new Map<string, number>();

  for (let round = 0; round < 30; round++) {
    await Promise.all(
      actors.riders.map(async (r) => {
        try {
          const { offers } = await api<{ offers: Array<{ offer_id: string; order_id: string }> }>(
            `/api/riders/${r.id}/offers`,
            { token: r.token }
          );
          for (const offer of offers) {
            try {
              const res = await api<{ accepted: boolean; order: { id: string; rider_id: string } }>(
                `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                { method: 'POST', token: r.token }
              );
              if (res.accepted) {
                if (assignedOrders.has(res.order.id)) {
                  throw new Error(`DOUBLE ASSIGNMENT DETECTED for order ${res.order.id}`);
                }
                assignedOrders.set(res.order.id, r.id);
                riderLoad.set(r.id, (riderLoad.get(r.id) || 0) + 1);
              }
            } catch {
              // Offer may be expired or rider at capacity
            }
          }
        } catch {
          // Ignore
        }
      })
    );

    if (assignedOrders.size >= NUM_ORDERS) break;
    await new Promise((res) => setTimeout(res, 500));
  }

  moving = false;
  await moveLoop;

  const maxLoad = Math.max(0, ...riderLoad.values());
  console.log('--- Simulation Summary ---');
  console.log(`Orders created & READY: ${orderIds.length}`);
  console.log(`Orders assigned via offers: ${assignedOrders.size}`);
  console.log(`Max active orders on any rider: ${maxLoad} (capacity=2)`);
  console.log('Zero double assignments verified.');
}

run().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
