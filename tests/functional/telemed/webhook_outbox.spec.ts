import { randomUUID } from 'node:crypto'
import { test } from '@japa/runner'
import { DateTime } from 'luxon'
import ace from '@adonisjs/core/services/ace'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import queue from '@rlanz/bull-queue/services/main'
import testUtils from '@adonisjs/core/services/test_utils'
import Tenant from '#modules/tenants/models/tenant'
import User from '#modules/users/models/user'
import Professional from '#modules/professionals/models/professional'
import Consultation from '#modules/consultations/models/consultation'
import { OutboxCheck } from '#modules/health/checks/outbox_check'
import VideoService from '#shared/services/video_service'
import VideoClosureService from '#modules/consultations/services/video_closure_service'
import ConsultationService from '#modules/consultations/services/consultation_service'
import ConsultationEventService from '#modules/consultations/services/consultation_event_service'
import DeliverConsultationWebhook, {
  WEBHOOK_MAX_ATTEMPTS,
} from '#modules/consultations/jobs/deliver_consultation_webhook'

const QUEUE = 'consultation-webhooks'

async function consultationFor(slug: string) {
  const tenant = await Tenant.create({ name: slug, slug, is_active: true })
  const user = await User.create({
    full_name: 'Synthetic doctor',
    email: `${slug}@example.test`,
    password: 'Synthetic2026!',
  })
  const professional = await Professional.create({
    tenant_id: tenant.id,
    user_id: user.id,
    crm: '123456',
    crm_uf: 'SP',
  })
  return Consultation.create({
    tenant_id: tenant.id,
    professional_id: professional.id,
    patient_name: 'Synthetic patient',
    patient_location: 'São Paulo/SP',
    status: 'scheduled',
    scheduled_at: DateTime.utc(),
    retain_until: DateTime.utc().plus({ years: 20 }),
  })
}

async function deliveryFor(c: Consultation, { attempts = 0, ageMinutes = 0 } = {}) {
  const id = randomUUID()
  await db.table('webhook_deliveries').insert({
    id,
    tenant_id: c.tenant_id,
    consultation_id: c.id,
    url: 'https://integrator.example.test/events',
    secret: 'synthetic',
    body: '{}',
    attempts,
    created_at: new Date(Date.now() - ageMinutes * 60_000),
  })
  return id
}

const isEnqueued = async (id: string) => Boolean(await queue.getOrSet(QUEUE).getJob(id))

/** Behaves like BullMQ while Redis is unreachable: the promise never settles. */
function stallQueue() {
  const original = queue.dispatch
  queue.dispatch = () => new Promise(() => {})
  return () => {
    queue.dispatch = original
  }
}

test.group('Durable webhook outbox', (group) => {
  group.each.setup(async () => {
    const rollback = await testUtils.db().withGlobalTransaction()
    // Other suites commit rows on purpose. Settle them inside this transaction only.
    await db.from('webhook_deliveries').update({ delivered_at: new Date() })
    await db.from('video_closures').update({ completed_at: new Date() })
    return rollback
  })

  test('dead deliveries from one clinic never hold back another clinic', async ({ assert }) => {
    const broken = await consultationFor('broken-integrator')
    const healthy = await consultationFor('healthy-integrator')
    const dead: string[] = []
    for (let i = 0; i < 120; i++)
      dead.push(await deliveryFor(broken, { attempts: WEBHOOK_MAX_ATTEMPTS, ageMinutes: 60 }))
    const fresh = await deliveryFor(healthy)

    const result = await new ConsultationEventService().dispatchPending()

    assert.deepEqual(result, { pending: 1, enqueued: 1, ok: true })
    assert.isTrue(await isEnqueued(fresh))
    assert.isFalse(await isEnqueued(dead[0]))
  })

  test('a request enqueues only its own consultation', async ({ assert }) => {
    const mine = await consultationFor('mine')
    const other = await consultationFor('other')
    const own = await deliveryFor(mine)
    const foreign = await deliveryFor(other)

    await new ConsultationEventService().dispatchPending({ consultationId: mine.id })

    assert.isTrue(await isEnqueued(own))
    assert.isFalse(await isEnqueued(foreign))
  })

  test('exhausted deliveries leave the outbox and come back only on request', async ({
    assert,
  }) => {
    const id = await deliveryFor(await consultationFor('exhausted'))
    const job = new DeliverConsultationWebhook()
    Object.assign(job, { logger: { error() {} } })
    await job.rescue({ deliveryId: id })
    const events = new ConsultationEventService()
    const before = await events.dispatchPending()
    assert.equal(before.pending, 0)

    assert.equal(await events.reviveExhausted(), 1)
    const after = await events.dispatchPending()
    assert.equal(after.enqueued, 1)
    assert.isTrue(await isEnqueued(id))
  })

  test('an unavailable queue cannot hang or fail a clinical transition', async ({
    assert,
    cleanup,
  }) => {
    cleanup(stallQueue())
    const c = await consultationFor('queue-down')
    await Tenant.query().where('id', c.tenant_id).update({
      webhook_url: 'https://integrator.example.test/events',
    })
    const pending = await deliveryFor(c)
    let closed = 0
    const video = new VideoService()
    video.close = async () => {
      closed++
    }
    app.container.swap(VideoService, () => video)
    cleanup(() => app.container.restore(VideoService))

    const startedAt = Date.now()
    const service = await app.container.make(ConsultationService)
    const record = await service.finish(c, 'cancelled', null)

    assert.equal(record.status, 'cancelled')
    assert.equal(closed, 1)
    assert.isBelow(Date.now() - startedAt, 5000)
    const row = await db.from('webhook_deliveries').where('id', pending).firstOrFail()
    assert.isNull(row.delivered_at)
  })

  test('a failure while closing the room keeps the recorded outcome', async ({ assert }) => {
    const service = new VideoClosureService(new VideoService())
    // No such consultation: the lookup inside the transaction rejects.
    assert.isFalse(await service.attempt(0, 0))
  })

  test('health warns, without failing, when durable work is stuck', async ({ assert }) => {
    const c = await consultationFor('stuck')
    const check = new OutboxCheck()
    await deliveryFor(c, { ageMinutes: 1 })
    const recent = await check.run()
    assert.equal(recent.status, 'ok')
    await deliveryFor(c, { ageMinutes: 30 })
    const result = await check.run()
    assert.equal(result.status, 'warning')
    assert.include(result.message, 'webhooks')
  })

  test('maintenance enqueues lost deliveries and prunes expired assertion markers', async ({
    assert,
  }) => {
    const c = await consultationFor('maintenance')
    const id = await deliveryFor(c)
    const user = await User.findByOrFail('email', 'maintenance@example.test')
    const [connection] = await db
      .table('headless_connections')
      .insert({
        tenant_id: c.tenant_id,
        service_user_id: user.id,
        issuer: 'synthetic',
        public_key: 'synthetic',
        patient_url: 'https://clinic.example.test',
      })
      .returning('id')
    const markers = [-120_000, 60_000].map((offset) => ({
      connection_id: connection.id ?? connection,
      nonce: randomUUID(),
      expires_at: new Date(Date.now() + offset),
    }))
    await db.table('headless_nonces').multiInsert(markers)

    const command = await ace.exec('telemed:maintenance', [])

    command.assertSucceeded()
    assert.isTrue(await isEnqueued(id))
    const left = await db
      .from('headless_nonces')
      .where('connection_id', markers[0].connection_id)
      .select('nonce')
    assert.deepEqual(
      left.map((marker) => marker.nonce),
      [markers[1].nonce]
    )
  })
})
