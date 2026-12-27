import { config } from '../config.js';
import { AppError } from '../errors.js';
import type { IStore } from '../store/interface.js';
import type { DispatchOffer, Order, RiderLocation } from '../types.js';

export type DelayReason =
  | 'NONE'
  | 'AWAITING_PAYMENT'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDERS_AVAILABLE'
  | 'DISPATCH_OFFER_TIMEOUT'
  | 'RIDER_EN_ROUTE_DELAY'
  | 'ORDER_CANCELLED';

export interface ToolCallRecord {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

export interface SupportResponse {
  order_id: string;
  status: string;
  delay_reason: DelayReason;
  eta_seconds: number | null;
  answer: string;
  tool_calls: ToolCallRecord[];
}

export class SupportAgent {
  constructor(private readonly store: IStore) {}

  private classifyDelay(
    order: Order,
    offers: DispatchOffer[],
    riderLocation: RiderLocation | null
  ): DelayReason {
    const nowMs = Date.now();
    const ageMinutes = (nowMs - new Date(order.created_at).getTime()) / 60000;

    if (order.status === 'CANCELLED') return 'ORDER_CANCELLED';
    if (order.status === 'DELIVERED') return 'NONE';
    if (order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED') {
      return 'AWAITING_PAYMENT';
    }
    if (order.status === 'ACCEPTED' && ageMinutes > 15) {
      return 'RESTAURANT_PREP_DELAY';
    }
    if (order.status === 'READY' && !order.rider_id) {
      const expiredCount = offers.filter((o) => o.status === 'EXPIRED').length;
      if (expiredCount > 0) return 'DISPATCH_OFFER_TIMEOUT';
      const readyMinutes = order.ready_at
        ? (nowMs - new Date(order.ready_at).getTime()) / 60000
        : ageMinutes;
      if (readyMinutes > 2 || offers.length === 0) return 'NO_RIDERS_AVAILABLE';
    }
    if ((order.status === 'READY' || order.status === 'PICKED_UP') && order.rider_id) {
      if (riderLocation && !riderLocation.online) {
        return 'RIDER_EN_ROUTE_DELAY';
      }
      if (ageMinutes > 25) return 'RIDER_EN_ROUTE_DELAY';
    }
    return 'NONE';
  }

  async ask(orderId: string, question: string): Promise<SupportResponse> {
    const toolCalls: ToolCallRecord[] = [];

    // Tool 1: get_order
    const order = await this.store.getOrder(orderId);
    toolCalls.push({
      tool: 'get_order',
      args: { order_id: orderId },
      result: order
        ? {
            id: order.id,
            status: order.status,
            payment_status: order.payment_status,
            rider_id: order.rider_id,
            eta_seconds: order.eta_seconds,
            created_at: order.created_at,
            ready_at: order.ready_at,
          }
        : null,
    });

    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    // Tool 2: get_dispatch_offers
    const offers = await this.store.getOffersForOrder(orderId);
    toolCalls.push({
      tool: 'get_dispatch_offers',
      args: { order_id: orderId },
      result: offers.map((o) => ({
        offer_id: o.offer_id,
        rider_id: o.rider_id,
        status: o.status,
        attempt: o.attempt,
      })),
    });

    // Tool 3: get_rider_location (if assigned)
    let riderLocation: RiderLocation | null = null;
    if (order.rider_id) {
      riderLocation = await this.store.getRiderLocation(order.rider_id);
      toolCalls.push({
        tool: 'get_rider_location',
        args: { rider_id: order.rider_id },
        result: riderLocation,
      });
    }

    // Tool 4: classify_delay
    const delayReason = this.classifyDelay(order, offers, riderLocation);
    toolCalls.push({
      tool: 'classify_delay',
      args: { order_id: orderId },
      result: { delay_reason: delayReason },
    });

    // Optional LLM synthesis strictly grounded in tool outputs
    if (config.geminiApiKey) {
      const llmAnswer = await this.tryGeminiSynthesis(question, toolCalls);
      if (llmAnswer) {
        return {
          order_id: order.id,
          status: order.status,
          delay_reason: delayReason,
          eta_seconds: order.eta_seconds,
          answer: llmAnswer,
          tool_calls: toolCalls,
        };
      }
    }

    const answer = this.buildGroundedAnswer(order, offers, riderLocation, delayReason, question);
    return {
      order_id: order.id,
      status: order.status,
      delay_reason: delayReason,
      eta_seconds: order.eta_seconds,
      answer,
      tool_calls: toolCalls,
    };
  }

  private buildGroundedAnswer(
    order: Order,
    offers: DispatchOffer[],
    riderLocation: RiderLocation | null,
    delayReason: DelayReason,
    _question: string
  ): string {
    const etaText =
      order.eta_seconds !== null
        ? `Estimated time remaining: ${Math.max(1, Math.round(order.eta_seconds / 60))} minute(s) (${order.eta_seconds}s).`
        : 'ETA is not yet available.';

    const statusDescriptions: Record<Order['status'], string> = {
      PLACED: `Order ${order.id} is currently PLACED (payment status: ${order.payment_status}).`,
      ACCEPTED: `Order ${order.id} is ACCEPTED and being prepared by the restaurant.`,
      READY: order.rider_id
        ? `Order ${order.id} is READY and assigned to rider ${order.rider_id} for pickup.`
        : `Order ${order.id} is READY and we are currently dispatching a rider (${offers.length} offer(s) sent).`,
      PICKED_UP: `Order ${order.id} has been PICKED_UP by rider ${order.rider_id} and is on the way.`,
      DELIVERED: `Order ${order.id} has been DELIVERED.`,
      CANCELLED: `Order ${order.id} was CANCELLED.`,
    };

    const delayDescriptions: Record<DelayReason, string> = {
      NONE: 'There are no detected delays.',
      AWAITING_PAYMENT: 'Delay reason: AWAITING_PAYMENT — order is waiting for payment confirmation.',
      RESTAURANT_PREP_DELAY: 'Delay reason: RESTAURANT_PREP_DELAY — restaurant preparation is taking longer than expected.',
      NO_RIDERS_AVAILABLE: 'Delay reason: NO_RIDERS_AVAILABLE — no online riders are currently available nearby.',
      DISPATCH_OFFER_TIMEOUT: 'Delay reason: DISPATCH_OFFER_TIMEOUT — previous rider offer(s) timed out and dispatch is retrying.',
      RIDER_EN_ROUTE_DELAY: 'Delay reason: RIDER_EN_ROUTE_DELAY — transit is taking longer than expected or rider signal is stale.',
      ORDER_CANCELLED: 'Delay reason: ORDER_CANCELLED — this order was cancelled.',
    };

    const locationNote =
      riderLocation && order.rider_id
        ? ` Rider last seen at (${riderLocation.lat.toFixed(4)}, ${riderLocation.lng.toFixed(4)}), online=${riderLocation.online}.`
        : '';

    return `${statusDescriptions[order.status]} ${etaText}${locationNote} ${delayDescriptions[delayReason]}`;
  }

  private async tryGeminiSynthesis(
    question: string,
    toolCalls: ToolCallRecord[]
  ): Promise<string | null> {
    try {
      const prompt = [
        'You are Tomato Live customer support. Answer the user question using ONLY the verified tool call results below.',
        'NEVER invent a status, ETA, or location not present in the tool outputs.',
        `User question: ${question}`,
        `Verified tool outputs: ${JSON.stringify(toolCalls)}`,
      ].join('\n');

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${config.geminiApiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
          }),
          signal: AbortSignal.timeout(4000),
        }
      );

      if (!res.ok) return null;
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
    } catch {
      return null;
    }
  }
}
