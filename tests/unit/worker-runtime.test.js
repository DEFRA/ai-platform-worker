import {
  DeleteMessageCommand,
  ReceiveMessageCommand
} from '@aws-sdk/client-sqs'

import { createWorkerRuntime } from '../../src/worker-runtime.js'
import { createFakeLogger } from '../fixtures/fakes/fake-logger.js'
import { createFakeMetrics } from '../fixtures/fakes/fake-metrics.js'
import {
  DEPLOYMENTS_REPO,
  TENANTS_REPO,
  exampleCommand
} from '../fixtures/gitops-messages.js'

const SETTINGS = {
  commandsQueueUrl:
    'http://floci:4566/000000000000/aip_gitops_commands_worker.fifo',
  eventsTopicArn:
    'arn:aws:sns:eu-west-2:000000000000:aip_gitops_events_worker.fifo',
  tenantsRepo: TENANTS_REPO,
  deploymentsRepo: DEPLOYMENTS_REPO,
  awsSqsEndpoint: 'http://floci:4566',
  awsSnsEndpoint: 'http://floci:4566',
  awsRegion: 'eu-west-2',
  handlerTimeoutMs: 30000,
  sqsWaitTimeSeconds: 20,
  shutdownWaitMs: 20000
}

function build (settings = SETTINGS) {
  const logger = createFakeLogger()
  const metrics = createFakeMetrics()
  const consumer = { start: vi.fn(), stop: vi.fn(), isRunning: false }
  const createConsumer = vi.fn().mockReturnValue(consumer)
  const sqs = { send: vi.fn() }
  const createClient = vi.fn().mockReturnValue(sqs)
  const createTopicClient = vi.fn().mockReturnValue({ send: vi.fn() })
  const createAppClient = vi.fn().mockReturnValue({ request: vi.fn() })
  const runtime = createWorkerRuntime(
    { logger, metrics },
    {
      settings,
      createClient,
      createTopicClient,
      createAppClient,
      createConsumer
    }
  )

  return {
    runtime,
    consumer,
    createConsumer,
    createClient,
    createTopicClient,
    createAppClient,
    metrics,
    logger,
    sqs
  }
}

describe('the worker runtime', () => {
  test('returns the commands consumer', () => {
    const { runtime, consumer } = build()

    expect(runtime).toBe(consumer)
  })

  test('consumes the commands queue with the settings', () => {
    const { createConsumer, logger } = build()

    expect(createConsumer).toHaveBeenCalledWith(
      expect.objectContaining({
        queueUrl: SETTINGS.commandsQueueUrl,
        sqs: { send: expect.any(Function) },
        logger,
        settings: {
          waitTimeSeconds: 20,
          handlerTimeoutMs: 30000,
          shutdownWaitMs: 20000
        }
      })
    )
  })

  test('times acknowledgements, and passes a receive on', async () => {
    const { createConsumer, sqs, metrics } = build()
    const consumed = createConsumer.mock.calls[0][0].sqs
    const receive = new ReceiveMessageCommand({ QueueUrl: 'q' })

    await consumed.send(receive, {})
    await consumed.send(new DeleteMessageCommand({ QueueUrl: 'q' }), {})

    expect(sqs.send).toHaveBeenCalledTimes(2)
    expect(sqs.send.mock.calls[0][0]).toBe(receive)
    expect(metrics.counter).toHaveBeenCalledTimes(1)
    expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
      operation: 'sqs.delete',
      outcome: 'success'
    })
  })

  test('opens a scope per message with the metrics client', () => {
    const { createConsumer, metrics } = build()
    const { handling } = createConsumer.mock.calls[0][0]

    expect(handling.metrics).toBe(metrics)
  })

  test(
    'has one handler per command type and acts only ' +
      'on the two state repositories',
    () => {
      const { createConsumer } = build()
      const { handling } = createConsumer.mock.calls[0][0]

      expect(Object.keys(handling.handlers).sort()).toEqual([
        'apply',
        'reconcile',
        'submit'
      ])
      expect(handling.allowedRepositories).toEqual(
        new Set([TENANTS_REPO, DEPLOYMENTS_REPO])
      )
      expect(handling.handlerTimeoutMs).toBe(30000)
    }
  )

  test('creates the SQS client for the local endpoint and region', () => {
    const { createClient } = build()

    expect(createClient).toHaveBeenCalledWith({
      endpoint: 'http://floci:4566',
      region: 'eu-west-2'
    })
  })

  test('uses no endpoint override on CDP', () => {
    const { createClient, createTopicClient } = build({
      ...SETTINGS,
      awsSqsEndpoint: null,
      awsSnsEndpoint: null
    })

    expect(createClient).toHaveBeenCalledWith({
      endpoint: undefined,
      region: 'eu-west-2'
    })
    expect(createTopicClient).toHaveBeenCalledWith({
      endpoint: undefined,
      region: 'eu-west-2'
    })
  })

  test('creates the SNS client for the local endpoint and region', () => {
    const { createTopicClient } = build()

    expect(createTopicClient).toHaveBeenCalledWith({
      endpoint: 'http://floci:4566',
      region: 'eu-west-2'
    })
  })

  test(
    'mints one token per state repository, scoped to ' +
      'that repository alone',
    () => {
      const { createAppClient } = build()

      expect(createAppClient.mock.calls.map(([scope]) => scope)).toEqual([
        { repositoryNames: ['ai-platform-tenants'] },
        { repositoryNames: ['ai-platform-deployments'] }
      ])
    }
  )

  test('reports the GitHub rate limit that remains as a gauge', () => {
    const { createAppClient, metrics } = build()

    createAppClient.mock.calls[0][1].onRateLimit(4200)

    expect(metrics.gauge).toHaveBeenCalledWith('githubRateRemaining', 4200)
  })

  test.each([
    ['no commands queue', { commandsQueueUrl: null }],
    ['no events topic', { eventsTopicArn: null }]
  ])('fails at once with %s', (_name, change) => {
    expect(() => build({ ...SETTINGS, ...change })).toThrow(
      'GITOPS_COMMANDS_QUEUE_URL and GITOPS_EVENTS_TOPIC_ARN must both be set'
    )
  })

  test('fails at once when the GitHub App credentials are missing', () => {
    const logger = createFakeLogger()

    expect(() =>
      createWorkerRuntime(
        { logger, metrics: createFakeMetrics() },
        {
          settings: SETTINGS,
          createClient: vi.fn().mockReturnValue({}),
          createTopicClient: vi.fn().mockReturnValue({}),
          createConsumer: vi.fn()
        }
      )
    ).toThrow(/GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID/)
  })

  test(
    'hands each handler a client scoped to the repository it works on',
    async () => {
      const { createAppClient, createConsumer } = build()
      const request = vi.fn().mockResolvedValue({ data: { workflow_runs: [] } })

      createAppClient.mockReturnValue({ request })

      createConsumer.mockClear()
      createWorkerRuntime(
        { logger: createFakeLogger(), metrics: createFakeMetrics() },
        {
          settings: SETTINGS,
          createClient: vi.fn().mockReturnValue({ send: vi.fn() }),
          createTopicClient: vi.fn().mockReturnValue({ send: vi.fn() }),
          createAppClient,
          createConsumer
        }
      )

      const { handling } = createConsumer.mock.calls[0][0]

      await handling.handlers.submit(exampleCommand(), {})

      expect(request).toHaveBeenCalledWith(
        expect.stringContaining('/runs'),
        expect.objectContaining({ owner: 'DEFRA', repo: 'ai-platform-tenants' })
      )
    }
  )

  test('reads its settings from configuration by default', () => {
    expect(() =>
      createWorkerRuntime(
        { logger: createFakeLogger(), metrics: createFakeMetrics() },
        {
          createClient: vi.fn(),
          createAppClient: vi.fn(),
          createConsumer: vi.fn()
        }
      )
    ).toThrow('GITOPS_COMMANDS_QUEUE_URL')
  })
})
