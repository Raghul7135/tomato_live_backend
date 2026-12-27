export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED' | 'CANCELLED';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface Order {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items: OrderItem[];
  total: number;
  pickup_location: LatLng;
  dropoff_location: LatLng;
  eta_seconds: number | null;
  surge_multiplier: number;
  batch_id: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Rider {
  id: string;
  name: string;
  capacity: number;
  active_orders: number;
  created_at: string;
}

export interface Restaurant {
  id: string;
  name: string;
  lat: number;
  lng: number;
  created_at: string;
}

export interface Customer {
  id: string;
  name: string;
  created_at: string;
}

export interface DispatchOffer {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  attempt: number;
  distance_km: number;
  surge_multiplier: number;
  expires_at: string;
  created_at: string;
}

export interface RiderLocation {
  rider_id: string;
  lat: number;
  lng: number;
  heading?: number;
  speed_mps?: number;
  updated_at: string;
  online: boolean;
}

export interface AuthUser {
  sub: string;
  role: Role;
}

export interface TrackingEvent {
  type: 'snapshot' | 'status_changed' | 'rider_assigned' | 'rider_location' | 'order_cancelled';
  order_id: string;
  status: OrderStatus;
  rider_id: string | null;
  rider_location?: LatLng | null;
  eta_seconds?: number | null;
  timestamp: string;
  message?: string;
}
