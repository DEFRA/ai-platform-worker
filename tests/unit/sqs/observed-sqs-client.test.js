import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand
} from '@aws-sdk/client-sqs'

import {
  createObservedSqsClient
} from '../../../src/sqs/observed-sqs-client.js'
import { createFakeLogger } from '../../fixtures/fakes/fake-logger.js'
import { createFakeMetrics } from '../../fixtures/fakes/fake-metrics.js'

const QUEUE_URL = 'http://floci/commands.fifo'

function setup (send = vi.fn().mockResolvedValue({})) {
  const logger = createFakeLogger()
  const metrics = createFakeMetrics()
  const client = createObservedSqsClient({ send }, { logger, metrics })

  return { client, send, logger, metrics }
}

describe('the SQS client that times what the worker does to a message', () => {
  test.each([
    ['deleting a message', DeleteMessageCommand, 'sqs.delete'],
    [
      'changing its visibility',
      ChangeMessageVisibilityCommand,
      'sqs.change_visibility'
    ]
  ])('times %s as an sqs call', async (_name, Command, action) => {
    const { client, send, logger, metrics } = setup(
      vi.fn().mockResolvedValue({ $metadata: { httpStatusCode: 200 } })
    )
    const command = new Command({ QueueUrl: QUEUE_URL, ReceiptHandle: 'r' })
    const options = { abortSignal: new AbortController().signal }

    await expect(client.send(command, options)).resolves.toEqual({
      $metadata: { httpStatusCode: 200 }
    })

    expect(send).toHaveBeenCalledWith(command, options)
    expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
      operation: action,
      outcome: 'success'
    })
    expect(logger.debug.mock.calls[0][0]).toMatchObject({
      event: { action, outcome: 'success' },
      http: { response: { status_code: 200 } }
    })
  })

  test('does not time a receive, which waits on purpose', async () => {
    const { client, send, logger, metrics } = setup()
    const command = new ReceiveMessageCommand({ QueueUrl: QUEUE_URL })

    await client.send(command, {})

    expect(send).toHaveBeenCalledWith(command, {})
    expect(metrics.counter).not.toHaveBeenCalled()
    expect(logger.debug).not.toHaveBeenCalled()
  })

  test('warns and rethrows when the acknowledgement fails', async () => {
    const error = Object.assign(new Error('gone for jo@example.com'), {
      name: 'ReceiptHandleIsInvalid',
      $metadata: { httpStatusCode: 400 }
    })
    const { client, logger, metrics } = setup(vi.fn().mockRejectedValue(error))

    await expect(
      client.send(new DeleteMessageCommand({ QueueUrl: QUEUE_URL }), {})
    ).rejects.toBe(error)

    expect(logger.warn.mock.calls[0][0]).toMatchObject({
      event: { action: 'sqs.delete', outcome: 'failure', reason: 'http_error' },
      http: { response: { status_code: 400 } },
      error: { type: 'ReceiptHandleIsInvalid' }
    })
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('example.com')
    expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
      operation: 'sqs.delete',
      outcome: 'failure'
    })
  })
})
