import type {
  Customer,
  DispatchOffer,
  LatLng,
  Order,
  OrderItem,
  OrderStatus,
  PaymentStatus,
  Restaurant,
  Rider,
  RiderLocation,
  TrackingEvent,
} from '../types.js';

export interface DispatchJob {
  order_id: string;
  attempt: number;
  excluded_rider_ids: string[];
}

export interface NearbyRider {
  rider_id: string;
  distance_km: number;
  lat: number;
  lng: number;
}

export interface CreateOrderInput {
  id: string;
  customer_id: string;
  restaurant_id: string;
  items: OrderItem[];
  total: number;
  pickup_location: LatLng;
  dropoff_location: LatLng;
  idempotency_key: string;
  request_hash: string;
  eta_seconds: number | null;
  surge_multiplier: number;
}

export interface IStore {
  init(): Promise<void>;
  close(): Promise<void>;

  // Actors
  createRider(rider: Rider): Promise<void>;
  getRider(id: string): Promise<Rider | null>;
  createRestaurant(restaurant: Restaurant): Promise<void>;
  getRestaurant(id: string): Promise<Restaurant | null>;
  createCustomer(customer: Customer): Promise<void>;
  getCustomer(id: string): Promise<Customer | null>;

  // Orders & Idempotency
  createOrderIdempotent(
    input: CreateOrderInput
  ): Promise<{ order: Order; created: boolean }>;
  getOrder(id: string): Promise<Order | null>;
  updateOrderStatus(params: {
    orderId: string;
    status: OrderStatus;
    paymentStatus?: PaymentStatus;
    etaSeconds?: number | null;
    releaseRider?: boolean;
  }): Promise<Order>;
  getActiveOrdersByRider(riderId: string): Promise<Order[]>;
  countRecentOrdersNear(location: LatLng, radiusKm: number, windowSeconds: number): Promise<number>;

  // Payments
  processPaymentWebhookIdempotent(params: {
    eventId: string;
    eventType: string;
    orderId: string;
    amount?: number;
  }): Promise<{ duplicate: boolean; order: Order | null }>;

  // Rider Locations (Geo + 60s TTL offline detection)
  setRiderLocation(loc: RiderLocation, ttlSeconds: number): Promise<void>;
  getRiderLocation(riderId: string): Promise<RiderLocation | null>;
  findNearestOnlineRiders(
    center: LatLng,
    radiusKm: number,
    limit?: number
  ): Promise<NearbyRider[]>;

  // Dispatch Queue
  enqueueDispatch(job: DispatchJob): Promise<void>;
  dequeueDispatch(timeoutMs?: number): Promise<DispatchJob | null>;

  // Offers & Race-safe Assignment
  createOffer(offer: DispatchOffer): Promise<void>;
  getOffer(offerId: string): Promise<DispatchOffer | null>;
  getPendingOffersForRider(riderId: string): Promise<DispatchOffer[]>;
  getOffersForOrder(orderId: string): Promise<DispatchOffer[]>;
  getExpiredPendingOffers(nowIso: string): Promise<DispatchOffer[]>;
  markOfferExpired(offerId: string): Promise<boolean>;
  acceptOfferAtomic(params: {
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
  >;
  assignBatchOrderAtomic(params: {
    riderId: string;
    orderId: string;
    batchId: string;
    etaSeconds: number | null;
  }): Promise<Order | null>;

  // Pub/Sub for live tracking
  publishTrackingEvent(event: TrackingEvent): Promise<void>;
  subscribeTrackingEvents(
    orderId: string,
    handler: (event: TrackingEvent) => void
  ): () => void;
}
