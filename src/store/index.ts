import { config } from '../config.js';
import type { IStore } from './interface.js';
import { PostgresRedisStore } from './postgresRedisStore.js';
import { SqliteStore } from './sqliteStore.js';

export type { IStore, DispatchJob, NearbyRider, CreateOrderInput } from './interface.js';

export function createStore(): IStore {
  if (config.databaseUrl && config.redisUrl) {
    return new PostgresRedisStore(config.databaseUrl, config.redisUrl);
  }
  return new SqliteStore(':memory:');
}
