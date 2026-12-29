import { setTimeout as sleep } from 'node:timers/promises'
import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import ConsultationEventService from '#modules/consultations/services/consultation_event_service'
import VideoClosureService from '#modules/consultations/services/video_closure_service'
import HeadlessRepository from '#modules/headless/repositories/headless_repository'

/** Drains every durable outbox. Safe to run on several machines at once. */
export default class Maintenance extends BaseCommand {
  static commandName = 'telemed:maintenance'
  static description = 'Enqueue pending webhooks, retry video closures and prune assertion markers'
  static options: CommandOptions = { startApp: true }

  @flags.number({ description: 'Repeat every N seconds until the process is stopped' })
  declare interval?: number

  async run() {
    if (this.interval !== undefined && !(this.interval >= 1)) {
      this.logger.error('--interval must be at least 1 second')
      this.exitCode = 1
      return
    }
    const stop = new AbortController()
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort())

    do {
      const healthy = await this.cycle()
      if (this.interval === undefined) {
        if (!healthy) this.exitCode = 1
        return
      }
      await sleep(this.interval * 1000, undefined, { signal: stop.signal }).catch(() => {})
    } while (!stop.signal.aborted)
  }

  private async cycle() {
    const results = [
      await this.step('webhooks', async () => {
        const { pending, enqueued, ok } = await new ConsultationEventService().dispatchPending({
          timeoutMs: 30_000,
        })
        return { done: enqueued, total: pending, ok }
      }),
      await this.step('video closures', async () => {
        const closures = await this.app.container.make(VideoClosureService)
        const { attempted, completed } = await closures.retryPending()
        return { done: completed, total: attempted, ok: completed === attempted }
      }),
      await this.step('assertion markers', async () => {
        const pruned = await new HeadlessRepository().pruneNonces()
        return { done: pruned, total: pruned, ok: true }
      }),
    ]
    return results.every(Boolean)
  }

  /** One failing step must not keep the others from running. */
  private async step(
    name: string,
    work: () => Promise<{ done: number; total: number; ok: boolean }>
  ) {
    try {
      const { done, total, ok } = await work()
      if (total > 0 || !ok) this.logger.info(`${name}: ${done}/${total}`)
      return ok
    } catch (error) {
      // Database messages can carry bindings with patient data: report only the error code.
      this.logger.error(`${name}: ${(error as { code?: string }).code ?? 'failed'}`)
      return false
    }
  }
}
