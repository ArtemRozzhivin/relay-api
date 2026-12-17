import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module.js';
import { dayOf } from '../billing/periods.js';

/**
 * How many of an account's requests with photos a model may decline in a UTC
 * day before that account's photos stop being sent until the next one (§6.3d).
 * Every account's photos go out under the server's one key, and a key that
 * keeps sending images a model refuses may be warned or suspended for all of
 * them. Five leaves room for a photo declined by mistake.
 */
export const PHOTO_REFUSALS_PER_DAY = 5;

// Long enough to outlive its day, after which nothing reads it.
const KEPT_SECONDS = 2 * 24 * 60 * 60;

const keyOf = (userId: string, at: Date) =>
  `ai:photo-refusals:${userId}:${dayOf(at).toISOString().slice(0, 10)}`;

/**
 * Counts, per account and UTC day, the requests with photos a model declined.
 * Kept in Redis, whose data is disposable (§4.6): a count lost costs at most
 * a few more photos sent.
 */
@Injectable()
export class PhotoRefusalsService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** Whether the account's photos may still be shown to the model today. */
  async photosAllowed(userId: string, now = new Date()) {
    const count = Number((await this.redis.get(keyOf(userId, now))) ?? 0);

    return count < PHOTO_REFUSALS_PER_DAY;
  }

  /** Counts one request with photos the model declined. */
  async recordRefusal(userId: string, now = new Date()) {
    const key = keyOf(userId, now);

    await this.redis.multi().incr(key).expire(key, KEPT_SECONDS).exec();
  }
}
