import type { LatLng, OrderStatus } from '../types.js';

const EARTH_RADIUS_KM = 6371;
const AVERAGE_RIDER_SPEED_MPS = 8.33; // ~30 km/h urban scooter speed
const PICKUP_HANDOFF_SECONDS = 120; // 2 min at restaurant
const DROPOFF_HANDOFF_SECONDS = 60; // 1 min at customer

export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function calculateEtaSeconds(params: {
  status: OrderStatus;
  pickupLocation: LatLng;
  dropoffLocation: LatLng;
  riderLocation?: LatLng | null;
  riderSpeedMps?: number;
}): number | null {
  const { status, pickupLocation, dropoffLocation, riderLocation, riderSpeedMps } = params;

  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return 0;
  }

  const speed = riderSpeedMps && riderSpeedMps > 1 ? riderSpeedMps : AVERAGE_RIDER_SPEED_MPS;

  if (status === 'PICKED_UP') {
    const origin = riderLocation ?? pickupLocation;
    const distMeters = haversineKm(origin, dropoffLocation) * 1000;
    return Math.max(30, Math.round(distMeters / speed + DROPOFF_HANDOFF_SECONDS));
  }

  // PLACED, ACCEPTED, or READY
  const restaurantToCustomerMeters = haversineKm(pickupLocation, dropoffLocation) * 1000;
  const leg2Seconds = restaurantToCustomerMeters / speed + DROPOFF_HANDOFF_SECONDS;

  if (riderLocation) {
    const riderToRestaurantMeters = haversineKm(riderLocation, pickupLocation) * 1000;
    const leg1Seconds = riderToRestaurantMeters / speed + PICKUP_HANDOFF_SECONDS;
    return Math.max(60, Math.round(leg1Seconds + leg2Seconds));
  }

  // No rider assigned yet: include estimated prep + dispatch buffer (5 min)
  return Math.max(120, Math.round(300 + PICKUP_HANDOFF_SECONDS + leg2Seconds));
}
