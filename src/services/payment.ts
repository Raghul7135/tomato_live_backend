import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { AppError } from '../errors.js';

export function verifyWebhookSignature(
  signatureHeader: string | undefined,
  rawBody: string,
  secret: string = config.paymentWebhookSecret
): void {
  if (!signatureHeader) {
    throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header');
  }

  const parts = signatureHeader.split(',').map((p) => p.trim());
  let timestampStr = '';
  let v1Hex = '';

  for (const part of parts) {
    if (part.startsWith('t=')) timestampStr = part.slice(2);
    else if (part.startsWith('v1=')) v1Hex = part.slice(3);
  }

  if (!timestampStr || !v1Hex) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
  }

  const timestampSec = Number(timestampStr);
  if (!Number.isFinite(timestampSec)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid timestamp in X-Signature');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestampSec) > 300) {
    throw new AppError(401, 'SIGNATURE_EXPIRED', 'Webhook signature timestamp outside tolerance window');
  }

  const signedPayload = `${timestampStr}.${rawBody}`;
  const expectedHex = createHmac('sha256', secret).update(signedPayload).digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(v1Hex, 'hex');

  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
  }
}
