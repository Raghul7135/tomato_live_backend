import dotenv from 'dotenv';

dotenv.config();

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || '',
  redisUrl: process.env.REDIS_URL || '',
  jwtSecret: process.env.JWT_SECRET || 'tomato_live_dev_jwt_secret_change_in_prod',
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  enableEvalHooks: (process.env.ENABLE_EVAL_HOOKS ?? 'true').toLowerCase() === 'true',
  dispatchRadiusKm: Number(process.env.DISPATCH_RADIUS_KM || 5),
  offerTtlSeconds: Number(process.env.OFFER_TTL_SECONDS || 30),
  riderOfflineSeconds: Number(process.env.RIDER_OFFLINE_SECONDS || 60),
  dispatchBatchRadiusKm: Number(process.env.DISPATCH_BATCH_RADIUS_KM || 1.5),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
};
