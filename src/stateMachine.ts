import { AppError } from './errors.js';
import type { OrderStatus, PaymentStatus, Role } from './types.js';

const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const TRANSITION_ROLES: Record<string, Role[]> = {
  'PLACED->ACCEPTED': ['restaurant', 'admin'],
  'PLACED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED->READY': ['restaurant', 'admin'],
  'ACCEPTED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'READY->PICKED_UP': ['rider', 'admin'],
  'READY->CANCELLED': ['restaurant', 'admin'],
  'PICKED_UP->DELIVERED': ['rider', 'admin'],
};

export function validateTransition(params: {
  from: OrderStatus;
  to: OrderStatus;
  role: Role;
  paymentStatus: PaymentStatus;
  assignedRiderId: string | null;
  actorId: string;
}): void {
  const { from, to, role, paymentStatus, assignedRiderId, actorId } = params;

  const allowed = ALLOWED_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Cannot transition order from ${from} to ${to}`
    );
  }

  const key = `${from}->${to}`;
  const allowedRoles = TRANSITION_ROLES[key] || [];
  if (!allowedRoles.includes(role)) {
    throw new AppError(
      403,
      'FORBIDDEN_TRANSITION',
      `Role '${role}' cannot transition order from ${from} to ${to}`
    );
  }

  if (to === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED') {
    throw new AppError(
      402,
      'PAYMENT_REQUIRED',
      'Order cannot be accepted before payment succeeds'
    );
  }

  if ((to === 'PICKED_UP' || to === 'DELIVERED') && role === 'rider') {
    if (!assignedRiderId || assignedRiderId !== actorId) {
      throw new AppError(
        403,
        'RIDER_NOT_ASSIGNED',
        'Only the assigned rider can update this order status'
      );
    }
  }
}
