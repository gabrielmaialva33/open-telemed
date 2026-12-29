import { BaseCheck, Result } from '@adonisjs/core/health'
import type { HealthCheckResult } from '@adonisjs/core/types/health'
import type { Limiter } from '@adonisjs/limiter'

/**
 * Login and every throttled route fail when the limiter store is unusable. The limiter keeps the
 * connection it was created with, so the Redis check can pass while this one fails.
 */
export class RateLimiterCheck extends BaseCheck {
  name = 'Rate limiter check'

  constructor(private limiter: Pick<Limiter, 'get'>) {
    super()
  }

  async run(): Promise<HealthCheckResult> {
    try {
      // Read only: it never consumes a request.
      await this.limiter.get('health')
      return Result.ok('Rate limiter store is reachable')
    } catch {
      // The endpoint is public and store errors can carry connection details.
      return Result.failed('Rate limiter store is unavailable')
    }
  }
}
