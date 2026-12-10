import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { verifyPayload } from '@hikyaku/shared/crypto'
import { queueName } from '@hikyaku/shared/constants/queue'
import { WORKER_LOCK_DURATION_MS } from '../../src/config.js'
import { deliveries, events } from '@hikyaku/shared/schema'
import { Worker } from 'bullmq'
import { eq } from 'drizzle-orm'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import '../../../api/src/config.js'
import { getQueue } from '../../../api/src/queue/client.js'
import { createApp } from '../../../api/src/server.js'
import { createTenantWithKey, deleteTenant } from '../../../api/test/helpers/tenant.js'
import { createUser } from '../../../api/test/helpers/user.js'
import '../../src/config.js'
import { getDb } from '../../src/db/client.js'
import { getRedisConnectionOptions } from '../../src/lib/redis.js'
import { processor } from '../../src/processor.js'

vi.mock('../../src/backoff.js', () => ({ calculateBackoffDelayMs: () => 100 }))

const app = createApp()
const apiServer = createServer(app)

async function tenantSession(tenantId: string) {
  const user = await createUser({ tenantId })
  const agent = request.agent(apiServer)
  const response = await agent
    .post('/v1/auth/login')
    .send({ email: user.email, password: user.password })
  expect(response.status).toBe(200)
  return agent
}

type CapturedRequest = {
  body: string
  headers: IncomingMessage['headers']
}

function startMockServer(): Promise<{
  port: number
  getCapture: () => CapturedRequest | undefined
  getCaptures: () => CapturedRequest[]
  close: () => Promise<void>
}> {
  let captured: CapturedRequest | undefined
  const captures: CapturedRequest[] = []
  let retryReplayAttempts = 0

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      captured = { body, headers: req.headers }
      captures.push(captured)
      const status =
        req.url === '/retry-replay' ? ([503, 400, 200][retryReplayAttempts++] ?? 200) : 200
      res.writeHead(status)
      res.end('ok')
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      resolve({
        port,
        getCapture: () => captured,
        getCaptures: () => captures,
        close: () =>
          new Promise((closeResolve, closeReject) => {
            server.close((err) => (err ? closeReject(err) : closeResolve()))
          }),
      })
    })
  })
}

async function waitForDeliveryStatus(
  deliveryId: string,
  status: string,
  timeoutMs = 10_000,
): Promise<void> {
  const db = getDb()
  const start = Date.now()

  while (Date.now() - start < timeoutMs) {
    const [row] = await db
      .select({ status: deliveries.status })
      .from(deliveries)
      .where(eq(deliveries.id, deliveryId))

    if (row?.status === status) {
      return
    }

    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  throw new Error(`timed out waiting for delivery ${deliveryId} to reach ${status}`)
}

describe('e2e pipeline', () => {
  let tenantId: string
  let apiKey: string
  let endpointSecret: string
  let agent: ReturnType<typeof request.agent>
  let worker: Worker
  let mockServer: Awaited<ReturnType<typeof startMockServer>>

  beforeAll(async () => {
    for (const job of await getQueue().getJobs([
      'waiting',
      'delayed',
      'completed',
      'failed',
      'paused',
    ])) {
      await job.remove()
    }

    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
    const tenant = await createTenantWithKey()
    tenantId = tenant.tenantId
    apiKey = tenant.apiKey
    agent = await tenantSession(tenantId)

    mockServer = await startMockServer()

    const endpointRes = await agent.post('/v1/endpoints').send({
      url: `http://127.0.0.1:${mockServer.port}/hook`,
      description: 'e2e pipeline',
    })

    expect(endpointRes.status).toBe(201)
    endpointSecret = endpointRes.body.secret as string

    worker = new Worker(queueName(), processor, {
      connection: getRedisConnectionOptions(),
      concurrency: 1,
      lockDuration: WORKER_LOCK_DURATION_MS,
    })
  })

  afterAll(async () => {
    await worker.close()
    await mockServer.close()
    await new Promise<void>((resolve, reject) =>
      apiServer.close((err) => (err ? reject(err) : resolve())),
    )
    for (const job of await getQueue().getJobs([
      'waiting',
      'delayed',
      'completed',
      'failed',
      'paused',
    ])) {
      await job.remove()
    }
    await deleteTenant(tenantId)
  })

  it('delivers a signed payload after ingest', async () => {
    const ingestBody = {
      idempotency_key: 'e2e-pipeline-1',
      type: 'order.created',
      payload: { order_id: 'ord_123', total: 99 },
    }

    const ingestRes = await request(apiServer)
      .post('/v1/events')
      .set('Authorization', `Bearer ${apiKey}`)
      .send(ingestBody)

    expect(ingestRes.status).toBe(202)

    const db = getDb()
    const [event] = await db
      .select({
        id: events.id,
        type: events.type,
        createdAt: events.createdAt,
        payload: events.payload,
      })
      .from(events)
      .where(eq(events.id, ingestRes.body.id as string))

    const [delivery] = await db
      .select({ id: deliveries.id, status: deliveries.status })
      .from(deliveries)
      .where(eq(deliveries.eventId, event.id))

    await waitForDeliveryStatus(delivery.id, 'succeeded')

    const [updatedDelivery] = await db
      .select({ status: deliveries.status })
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id))

    expect(updatedDelivery.status).toBe('succeeded')

    const captured = mockServer.getCapture()
    expect(captured).toBeDefined()

    const parsed = JSON.parse(captured!.body)
    expect(parsed).toEqual({
      id: event.id,
      type: event.type,
      created_at: event.createdAt.toISOString(),
      data: event.payload,
    })

    expect(captured!.headers['x-webhook-id']).toBe(delivery.id)

    const timestamp = Number(captured!.headers['x-webhook-timestamp'])
    const signature = String(captured!.headers['x-webhook-signature'])
    expect(verifyPayload(endpointSecret, timestamp, captured!.body, signature)).toBe(true)
  })

  it('retries, replays and isolates a real signed delivery', async () => {
    const otherTenant = await createTenantWithKey()
    try {
      const otherAgent = await tenantSession(otherTenant.tenantId)
      const endpoint = await agent.post('/v1/endpoints').send({
        url: `http://127.0.0.1:${mockServer.port}/retry-replay`,
      })
      expect(endpoint.status).toBe(201)
      const ingest = await request(apiServer)
        .post('/v1/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({ idempotency_key: 'retry-replay-stake', type: 'stake', payload: { ok: true } })
      expect(ingest.status).toBe(202)
      const rows = await getDb()
        .select()
        .from(deliveries)
        .where(eq(deliveries.eventId, ingest.body.id))
      const delivery = rows.find((row) => row.endpointId === endpoint.body.id)
      expect(delivery).toBeDefined()
      if (!delivery) throw new Error('Expected delivery was not created')
      await waitForDeliveryStatus(delivery.id, 'failed')
      const failed = await agent.get(`/v1/deliveries/${delivery.id}`)
      expect(failed.status).toBe(200)
      expect(failed.body.status).toBe('failed')
      expect((await otherAgent.get(`/v1/deliveries/${delivery.id}`)).status).toBe(404)
      expect((await otherAgent.post(`/v1/deliveries/${delivery.id}/replay`)).status).toBe(404)
      const replay = await agent.post(`/v1/deliveries/${delivery.id}/replay`)
      expect(replay.status).toBe(202)
      await waitForDeliveryStatus(delivery.id, 'succeeded')
      const receipts = mockServer
        .getCaptures()
        .filter((capture) => capture.headers['x-webhook-id'] === delivery.id)
      expect(receipts).toHaveLength(3)
      for (const receipt of receipts) {
        const timestamp = receipt.headers['x-webhook-timestamp']
        const expected = createHmac('sha256', endpoint.body.secret)
          .update(`${timestamp}.${receipt.body}`, 'utf8')
          .digest('hex')
        expect(receipt.headers['x-webhook-signature']).toBe(`sha256=${expected}`)
        expect(JSON.parse(receipt.body).data).toEqual({ ok: true })
      }
      expect(
        (await agent.patch(`/v1/endpoints/${endpoint.body.id}`).send({ status: 'disabled' }))
          .status,
      ).toBe(200)
    } finally {
      await deleteTenant(otherTenant.tenantId)
    }
  })

  it('delivers to every active endpoint and excludes disabled endpoints', async () => {
    const second = await agent.post('/v1/endpoints').send({
      url: `http://127.0.0.1:${mockServer.port}/second`,
    })
    const disabled = await agent.post('/v1/endpoints').send({
      url: `http://127.0.0.1:${mockServer.port}/disabled`,
    })
    expect(second.status).toBe(201)
    expect(disabled.status).toBe(201)
    const disable = await agent
      .patch(`/v1/endpoints/${disabled.body.id}`)
      .send({ status: 'disabled' })
    expect(disable.status).toBe(200)
    const ingested = await request(apiServer)
      .post('/v1/events')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({
        idempotency_key: 'fanout-active-only',
        type: 'fanout.test',
        payload: { fanout: true },
      })
    expect(ingested.status).toBe(202)
    const rows = await getDb()
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, ingested.body.id))
    expect(rows).toHaveLength(2)
    expect(rows.some((row) => row.endpointId === second.body.id)).toBe(true)
    expect(rows.some((row) => row.endpointId === disabled.body.id)).toBe(false)
    await Promise.all(rows.map((row) => waitForDeliveryStatus(row.id, 'succeeded')))
    const receipts = mockServer
      .getCaptures()
      .filter((receipt) => JSON.parse(receipt.body).id === ingested.body.id)
    expect(receipts).toHaveLength(2)
    expect(receipts.map((receipt) => receipt.headers['x-webhook-id']).sort()).toEqual(
      rows.map((row) => row.id).sort(),
    )
    for (const receipt of receipts) {
      const delivery = rows.find((row) => row.id === receipt.headers['x-webhook-id'])!
      const secret = delivery.endpointId === second.body.id ? second.body.secret : endpointSecret
      expect(JSON.parse(receipt.body).data).toEqual({ fanout: true })
      expect(
        verifyPayload(
          secret,
          Number(receipt.headers['x-webhook-timestamp']),
          receipt.body,
          String(receipt.headers['x-webhook-signature']),
        ),
      ).toBe(true)
    }
  })
})
