import { PublishCommand } from '@aws-sdk/client-sns'

import {
  createCollector,
  runInScope
} from '../../../src/common/helpers/observability/call-collector.js'
import {
  createSnsEventsPublisher
} from '../../../src/events/sns-events-publisher.js'
import {
  describeEventsPublisherContract
} from '../../fixtures/contracts/events-publisher-contract.js'
import { createFakeLogger } from '../../fixtures/fakes/fake-logger.js'
import { createFakeMetrics } from '../../fixtures/fakes/fake-metrics.js'
import {
  createInMemoryEventsPublisher
} from '../../fixtures/fakes/in-memory-events-publisher.js'
import { exampleEvent, OPERATION_ID } from '../../fixtures/gitops-messages.js'

const TOPIC_ARN =
  'arn:aws:sns:eu-west-2:000000000000:aip_gitops_events_worker.fifo'

describeEventsPublisherContract('in-memory fake', () => {
  const fake = createInMemoryEventsPublisher()

  return { publisher: fake, published: () => fake.events }
})

describeEventsPublisherContract('SNS adapter', () => {
  const sent = []
  const client = {
    // A publish the signal has aborted never reaches the topic.
    send: vi.fn(async (command, { abortSignal } = {}) => {
      abortSignal?.throwIfAborted()
      sent.push(JSON.parse(command.input.Message))
    })
  }

  return {
    publisher: createSnsEventsPublisher({ client, topicArn: TOPIC_ARN }),
    published: () => sent
  }
})

function setup (send = vi.fn().mockResolvedValue({})) {
  const client = { send }

  return {
    client,
    publisher: createSnsEventsPublisher({ client, topicArn: TOPIC_ARN })
  }
}

describe('the SNS events publisher', () => {
  test(
    'publishes JSON grouped by operation and deduplicated by event ID',
    async () => {
      const { client, publisher } = setup()
      const event = exampleEvent('committed', { source: 'reconciler' })

      await publisher.publish(event)

      const [command] = client.send.mock.calls[0]

      expect(command).toBeInstanceOf(PublishCommand)
      expect(command.input).toEqual({
        TopicArn: TOPIC_ARN,
        Message: JSON.stringify(event),
        MessageGroupId: OPERATION_ID,
        MessageDeduplicationId: event.eventId
      })
    }
  )

  test('passes the handler signal to the publish', async () => {
    const { client, publisher } = setup()
    const signal = new AbortController().signal

    await publisher.publish(exampleEvent('requested'), { signal })

    expect(client.send.mock.calls[0][1]).toEqual({ abortSignal: signal })
  })

  test('refuses an invalid event without publishing anything', async () => {
    const { client, publisher } = setup()

    await expect(
      publisher.publish(exampleEvent('requested', { surprise: true }))
    ).rejects.toMatchObject({ code: 'invalid-event' })
    expect(client.send).not.toHaveBeenCalled()
  })

  test('propagates a failure, so SQS redelivers the command', async () => {
    const error = Object.assign(new Error('denied'), { status: 403 })
    const { publisher } = setup(vi.fn().mockRejectedValue(error))

    await expect(publisher.publish(exampleEvent('requested'))).rejects.toBe(
      error
    )
  })

  describe('timing the publish for the command summary and the metrics', () => {
    function scoped (send) {
      const logger = createFakeLogger()
      const metrics = createFakeMetrics()
      const { publisher } = setup(send)

      return {
        logger,
        metrics,
        collector: createCollector({ logger, metrics }),
        publish: (collector) =>
          runInScope(collector, () =>
            publisher.publish(exampleEvent('requested'))
          )
      }
    }

    test('times a publish as an sns call and records it', async () => {
      const { logger, metrics, collector, publish } = scoped(
        vi.fn().mockResolvedValue({ $metadata: { httpStatusCode: 200 } })
      )

      await publish(collector)

      const dimensions = { operation: 'sns.publish', outcome: 'success' }
      expect(metrics.millis).toHaveBeenCalledWith(
        'callDuration',
        expect.any(Number),
        dimensions
      )
      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, dimensions)
      expect(logger.debug.mock.calls[0][0]).toMatchObject({
        event: { action: 'sns.publish', outcome: 'success' },
        http: { response: { status_code: 200 } }
      })
      expect(collector.summary().message).toMatch(
        /^Request summary: sns 1 call /
      )
    })

    test('warns with the failure and still throws it', async () => {
      const error = Object.assign(new Error('denied for jo@example.com'), {
        name: 'AuthorizationError',
        $metadata: { httpStatusCode: 403 }
      })
      const { logger, metrics, collector, publish } = scoped(
        vi.fn().mockRejectedValue(error)
      )

      await expect(publish(collector)).rejects.toBe(error)

      expect(logger.warn.mock.calls[0]).toEqual([
        {
          event: {
            action: 'sns.publish',
            duration: expect.any(Number),
            outcome: 'failure',
            reason: 'http_error'
          },
          http: { response: { status_code: 403 } },
          error: { type: 'AuthorizationError' }
        },
        expect.stringMatching(/^sns\.publish failure in \d+ ms$/)
      ])
      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
        operation: 'sns.publish',
        outcome: 'failure'
      })
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(
        'example.com'
      )
    })

    test('reports a publish stopped by the signal as aborted', async () => {
      const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
      const { logger, collector, publish } = scoped(
        vi.fn().mockRejectedValue(abort)
      )

      await expect(publish(collector)).rejects.toBe(abort)

      expect(logger.warn.mock.calls[0][0].event.reason).toBe('aborted')
    })

    test('does not time an event it refuses before publishing', async () => {
      const { metrics, collector } = scoped()
      const { publisher } = setup()

      await expect(
        runInScope(collector, () =>
          publisher.publish(exampleEvent('requested', { surprise: true }))
        )
      ).rejects.toMatchObject({ code: 'invalid-event' })

      expect(metrics.counter).not.toHaveBeenCalled()
      expect(collector.summary()).toBeNull()
    })
  })
})
