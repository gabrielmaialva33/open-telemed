import { BaseCheck, Result } from '@adonisjs/core/health'
import type { HealthCheckResult } from '@adonisjs/core/types/health'
import db from '@adonisjs/lucid/services/db'

const STALE_AFTER_MINUTES = 15

/**
 * Warns when durable work is not draining: a stopped worker or scheduler, an unreachable
 * integrator, or a video provider that keeps failing. It never reports unhealthy, because
 * restarting the web process would not help. The endpoint is public, so no counts or ids.
 */
export class OutboxCheck extends BaseCheck {
  name = 'Telemed outbox check'

  async run(): Promise<HealthCheckResult> {
    const before = new Date(Date.now() - STALE_AFTER_MINUTES * 60_000)
    try {
      const [webhook, closure] = await Promise.all([
        db
          .from('webhook_deliveries')
          .whereNull('delivered_at')
          .where('created_at', '<', before)
          .select('id')
          .first(),
        db
          .from('video_closures')
          .whereNull('completed_at')
          .where('created_at', '<', before)
          .select('consultation_id')
          .first(),
      ])
      const stale = [webhook && 'webhooks', closure && 'video closures'].filter(Boolean)
      if (stale.length)
        return Result.warning(
          `Pending for over ${STALE_AFTER_MINUTES} minutes: ${stale.join(', ')}`
        )
      return Result.ok('Durable work is draining')
    } catch {
      // Database availability has its own check.
      return Result.warning('Outbox state is unavailable')
    }
  }
}
