import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import ConsultationEventService from '#modules/consultations/services/consultation_event_service'

export default class DispatchWebhooks extends BaseCommand {
  static commandName = 'telemed:dispatch-webhooks'
  static description = 'Enqueue pending durable consultation webhooks'
  static options: CommandOptions = { startApp: true }

  @flags.boolean({ description: 'Also retry deliveries that used up every attempt' })
  declare exhausted: boolean

  async run() {
    const events = new ConsultationEventService()
    if (this.exhausted) this.logger.info(`Entregas reativadas: ${await events.reviveExhausted()}`)
    const result = await events.dispatchPending({ timeoutMs: 30_000 })
    if (!result.ok) {
      this.logger.error(`Fila indisponível: ${result.enqueued}/${result.pending} enfileirados.`)
      this.exitCode = 1
      return
    }
    this.logger.success(`Webhooks pendentes enfileirados: ${result.enqueued}.`)
  }
}
