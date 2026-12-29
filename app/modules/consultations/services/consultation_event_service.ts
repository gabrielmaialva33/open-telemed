import { randomUUID } from 'node:crypto'
import { DateTime } from 'luxon'
import encryption from '@adonisjs/core/services/encryption'
import logger from '@adonisjs/core/services/logger'
import db from '@adonisjs/lucid/services/db'
import queue from '@rlanz/bull-queue/services/main'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import AuditLog from '#modules/audits/models/audit_log'
import type Consultation from '#modules/consultations/models/consultation'
import Professional from '#modules/professionals/models/professional'
import Tenant from '#modules/tenants/models/tenant'
import DeliverConsultationWebhook, {
  WEBHOOK_MAX_ATTEMPTS,
} from '#modules/consultations/jobs/deliver_consultation_webhook'

export default class ConsultationEventService {
  async audit(
    c: Consultation,
    action: string,
    trx: TransactionClientContract,
    userId?: number,
    metadata: Record<string, unknown> = {}
  ) {
    await AuditLog.create(
      {
        user_id: userId ?? null,
        resource: 'consultations',
        resource_id: c.id,
        action,
        result: 'granted',
        metadata: { tenant_id: c.tenant_id, ...metadata },
      },
      { client: trx }
    )
  }

  async status(
    c: Consultation,
    trx: TransactionClientContract,
    userId?: number,
    event = 'consultation.status_changed'
  ) {
    c.revision = (c.revision ?? 0) + 1
    await c.useTransaction(trx).save()
    await this.audit(
      c,
      event === 'consultation.updated'
        ? 'updated'
        : event === 'consultation.interrupted'
          ? 'interrupted'
          : c.status,
      trx,
      userId,
      {
        status: c.status,
        outcome: c.outcome,
      }
    )
    if (c.outcome) await this.audit(c, 'outcome', trx, userId, { outcome: c.outcome })
    const tenant = await Tenant.findOrFail(c.tenant_id, { client: trx })
    if (!tenant.webhook_url || !tenant.webhook_secret) return
    const professional = await Professional.query({ client: trx })
      .where('tenant_id', c.tenant_id)
      .where('id', c.professional_id)
      .firstOrFail()
    const id = randomUUID()
    const body = JSON.stringify({
      id,
      event_id: id,
      event,
      occurred_at: DateTime.utc().toISO(),
      tenant_id: c.tenant_id,
      consultation: {
        id: c.id,
        revision: c.revision,
        record_schema_version: 1,
        outcome_author: c.outcome_author
          ? {
              kind: c.outcome_author.kind,
              user_id: c.outcome_author.user_id,
              attributed_at: c.outcome_author.attributed_at,
            }
          : null,
        external_id: c.external_id,
        status: c.status,
        outcome: c.outcome,
        modality: 'teleconsulta',
        professional: {
          id: professional.id,
          crm: c.professional_snapshot?.crm ?? professional.crm,
          crm_uf: c.professional_snapshot?.crm_uf ?? professional.crm_uf,
        },
        admitted_at: c.admitted_at?.toISO() ?? null,
        scheduled_at: c.scheduled_at.toISO(),
        started_at: c.started_at?.toISO() ?? null,
        ended_at: c.ended_at?.toISO() ?? null,
      },
    })
    await trx.table('webhook_deliveries').insert({
      id,
      tenant_id: c.tenant_id,
      consultation_id: c.id,
      url: tenant.webhook_url,
      secret: encryption.encrypt(tenant.webhook_secret),
      body,
      created_at: new Date(),
    })
  }

  /**
   * Hand committed deliveries to the queue. The outbox row is the source of truth: this never
   * throws, and an unavailable queue delays the caller by at most `timeoutMs`. Requests pass their
   * own consultation, so one clinic's backlog cannot hold back another clinic's events.
   */
  async dispatchPending({
    consultationId,
    timeoutMs = 2000,
  }: { consultationId?: number; timeoutMs?: number } = {}) {
    let pending = 0
    let enqueued = 0
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Queue unavailable')), timeoutMs)
    })
    // Without this handler a deadline reached outside the race would be an unhandled rejection.
    deadline.catch(() => {})
    try {
      const query = db
        .from('webhook_deliveries')
        .select('id')
        .whereNull('delivered_at')
        .where('attempts', '<', WEBHOOK_MAX_ATTEMPTS)
        .orderBy('created_at')
        .limit(5000)
      if (consultationId !== undefined) query.where('consultation_id', consultationId)
      const deliveries = await query
      pending = deliveries.length
      for (const delivery of deliveries) {
        await Promise.race([this.enqueue(delivery.id), deadline])
        enqueued++
      }
    } catch {
      // The durable outbox can be replayed with telemed:maintenance or telemed:dispatch-webhooks.
      logger.error(
        { event: 'webhook_enqueue_failed', consultationId, pending, enqueued },
        'Falha ao enfileirar webhooks'
      )
      return { pending, enqueued, ok: false }
    } finally {
      clearTimeout(timer)
    }
    return { pending, enqueued, ok: true }
  }

  /** Give deliveries that used up their attempts another full round. */
  async reviveExhausted() {
    const updated = await db
      .from('webhook_deliveries')
      .whereNull('delivered_at')
      .where('attempts', '>=', WEBHOOK_MAX_ATTEMPTS)
      .update({ attempts: 0 })
    return Number(updated)
  }

  private enqueue(deliveryId: string) {
    return queue.dispatch(
      DeliverConsultationWebhook,
      { deliveryId },
      {
        // The id makes enqueueing idempotent while a job exists. Finished jobs must not linger,
        // otherwise their id would silently swallow a later replay.
        jobId: deliveryId,
        removeOnComplete: true,
        removeOnFail: true,
        attempts: WEBHOOK_MAX_ATTEMPTS,
        backoff: { type: 'exponential', delay: 5000 },
        queueName: 'consultation-webhooks',
      }
    )
  }
}
