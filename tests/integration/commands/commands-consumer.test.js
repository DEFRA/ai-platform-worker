import { EventEmitter } from 'node:events'
import pino from 'pino'

import {
  createCommandsConsumer,
  createMessageHandler
} from '../../../src/commands/commands-consumer.js'
import { observe } from '../../../src/common/helpers/observability/observe.js'
import { createFakeLogger } from '../../fixtures/fakes/fake-logger.js'
import { createFakeMetrics } from '../../fixtures/fakes/fake-metrics.js'
import { createFakeSqsQueue } from '../../fixtures/fakes/fake-sqs-queue.js'
import {
  CDP_REQUEST_ID,
  OID,
  OPERATION_ID,
  TENANTS_REPO,
  DEPLOYMENTS_REPO,
  exampleApply,
  exampleCommand,
  exampleReconcile
} from '../../fixtures/gitops-messages.js'

const QUEUE_URL =
  'http://floci:4566/000000000000/aip_gitops_commands_worker.fifo'
const ALLOWED = new Set([TENANTS_REPO, DEPLOYMENTS_REPO])
const SETTINGS = {
  waitTimeSeconds: 20,
  handlerTimeoutMs: 30000,
  shutdownWaitMs: 20000
}

function setup ({ handlers, handlerTimeoutMs = 30000 } = {}) {
  const logger = createFakeLogger()
  const metrics = createFakeMetrics()
  const allHandlers = {
    submit: vi.fn().mockResolvedValue('dispatched'),
    apply: vi.fn().mockResolvedValue('dispatched'),
    reconcile: vi.fn().mockResolvedValue('requested'),
    ...handlers
  }

  return {
    logger,
    metrics,
    handlers: allHandlers,
    handleMessage: createMessageHandler({
      handlers: allHandlers,
      allowedRepositories: ALLOWED,
      handlerTimeoutMs,
      logger,
      metrics
    })
  }
}

const message = (body) => ({ MessageId: 'm-1', Body: JSON.stringify(body) })

describe('the commands consumer message handler', () => {
  test(
    'runs the command type handler with a signal and a logger bound to IDs',
    async () => {
      const { handleMessage, handlers, logger } = setup()
      const command = exampleCommand()

      await handleMessage(message(command))

      expect(handlers.submit).toHaveBeenCalledWith(command, {
        signal: expect.any(AbortSignal),
        logger
      })
      expect(logger.bindings).toEqual([
        {
          commandId: command.commandId,
          operationId: OPERATION_ID,
          type: 'submit',
          environment: 'infradev',
          traceparent: command.traceparent,
          trace: { id: CDP_REQUEST_ID }
        }
      ])
    }
  )

  test.each([
    ['submit', exampleCommand()],
    ['apply', exampleApply()],
    ['reconcile', exampleReconcile('requested')]
  ])('routes a %s command to its own handler only', async (type, command) => {
    const { handleMessage, handlers } = setup()

    await handleMessage(message(command))

    for (const [name, handler] of Object.entries(handlers)) {
      expect(handler).toHaveBeenCalledTimes(name === type ? 1 : 0)
    }
  })

  test(
    'AC13: binds the CDP request ID as the trace ID, omitting it when absent',
    async () => {
      const { handleMessage, logger } = setup()

      await handleMessage(message(exampleApply()))

      expect(logger.bindings[0]).not.toHaveProperty('trace')
    }
  )

  test(
    'never logs the document, the requester or the message body',
    async () => {
      const { handleMessage, logger } = setup()
      const command = exampleCommand()

      await handleMessage(message(command))

      const logged = JSON.stringify([
        logger.bindings,
        logger.info.mock.calls,
        logger.warn.mock.calls,
        logger.error.mock.calls
      ])

      expect(logged).not.toContain(OID)
      expect(logged).not.toContain('"revision"')
    }
  )

  test('counts a handled command by type and outcome', async () => {
    const { handleMessage, metrics } = setup()

    await handleMessage(message(exampleCommand()))

    expect(metrics.counter).toHaveBeenCalledWith('commandsHandled', 1, {
      type: 'submit',
      outcome: 'dispatched'
    })
  })

  test(
    'a handler failure is logged and rethrown, so it is not acknowledged',
    async () => {
      const error = Object.assign(new Error('GitHub is down'), {
        code: 'x-down'
      })
      const { handleMessage, logger, metrics } = setup({
        handlers: { submit: vi.fn().mockRejectedValue(error) }
      })

      await expect(handleMessage(message(exampleCommand()))).rejects.toBe(error)
      expect(logger.error).toHaveBeenCalledWith(
        { code: 'x-down', message: 'GitHub is down' },
        expect.stringContaining('redelivered')
      )
      expect(metrics.counter).toHaveBeenCalledWith('commandsHandled', 1, {
        type: 'submit',
        outcome: 'error'
      })
    }
  )

  test('a failure with no code is logged by its name', async () => {
    const { handleMessage, logger } = setup({
      handlers: { submit: vi.fn().mockRejectedValue(new TypeError('bad')) }
    })

    await expect(handleMessage(message(exampleCommand()))).rejects.toThrow(
      'bad'
    )
    expect(logger.error.mock.calls[0][0].code).toBe('TypeError')
  })

  test.each([
    ['not JSON', { MessageId: 'm-2', Body: '{nope' }, 'invalid-command-json'],
    [
      'not a command',
      message({ schema: 'aip.gitops.command/1', type: 'submit' }),
      'invalid-command'
    ],
    [
      'a command with an extra field',
      message(exampleCommand({ surprise: true })),
      'invalid-command'
    ]
  ])('%s: refused and rethrown, never handled', async (_name, body, code) => {
    const { handleMessage, handlers, logger, metrics } = setup()

    await expect(handleMessage(body)).rejects.toMatchObject({ code })
    expect(
      Object.values(handlers).every((handler) => !handler.mock.calls.length)
    ).toBe(true)
    expect(logger.warn).toHaveBeenCalledWith(
      { messageId: body.MessageId, code },
      expect.stringContaining('dead-lettered')
    )
    expect(metrics.counter).toHaveBeenCalledWith('commandsHandled', 1, {
      type: 'unknown',
      outcome: 'error'
    })
  })

  test(
    'a command for a repository the worker is not for is refused',
    async () => {
      const { handleMessage, handlers } = setup()

      await expect(
        handleMessage(
          message(exampleCommand({ repository: 'DEFRA/elsewhere' }))
        )
      ).rejects.toMatchObject({ code: 'repository-refused' })
      expect(handlers.submit).not.toHaveBeenCalled()
    }
  )

  test(
    'the handler signal aborts at the handler timeout, stopping every call',
    async () => {
      const { handleMessage, handlers } = setup({
        handlerTimeoutMs: 20,
        handlers: {
          submit: vi.fn(
            (_command, { signal }) =>
              new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason))
              })
          )
        }
      })

      await expect(
        handleMessage(message(exampleCommand()))
      ).rejects.toMatchObject({
        name: 'TimeoutError'
      })
      expect(handlers.submit).toHaveBeenCalledTimes(1)
    }
  )

  describe('the summary of the calls made while handling one command', () => {
    const summaryLines = (logger) =>
      logger.info.mock.calls.filter(
        ([line]) => line?.event?.action === 'request.summary'
      )

    test('writes one info line for the calls a handler made', async () => {
      const { handleMessage, logger } = setup({
        handlers: {
          submit: vi.fn(async () => {
            await observe('github', 'runs.list', async () => ({ status: 200 }))
            await observe('github', 'runs.list', async () => ({ status: 200 }))
            await observe('sns', 'publish', async () => ({}))

            return 'dispatched'
          })
        }
      })

      await handleMessage(message(exampleCommand()))

      expect(summaryLines(logger)).toHaveLength(1)
      const [line, text] = summaryLines(logger)[0]
      expect(line).toEqual({
        event: {
          action: 'request.summary',
          duration: expect.any(Number),
          outcome: 'success'
        }
      })
      expect(Number.isInteger(line.event.duration)).toBe(true)
      expect(text).toMatch(
        /^Request summary: github 2 calls \d+ ms; sns 1 call \d+ ms$/
      )
    })

    test(
      'carries only IDs on every real log line: calls, summary and handled',
      async () => {
        const written = []
        const real = pino(
          { level: 'debug' },
          { write: (line) => written.push(JSON.parse(line)) }
        )
        const handleMessage = createMessageHandler({
          handlers: {
            submit: async () => {
              await observe('github', 'runs.list', async () => ({}))

              return 'dispatched'
            }
          },
          allowedRepositories: ALLOWED,
          handlerTimeoutMs: 30000,
          logger: real,
          metrics: createFakeMetrics()
        })

        await handleMessage(message(exampleCommand()))

        const actions = written.map((line) => line.event?.action)
        expect(actions).toEqual(
          expect.arrayContaining(['github.runs.list', 'request.summary'])
        )
        const allowed = new Set([
          'level', 'time', 'pid', 'hostname', 'msg', 'event', 'commandId',
          'operationId', 'type', 'environment', 'traceparent', 'trace',
          'outcome'
        ])
        for (const line of written) {
          expect(Object.keys(line).filter((key) => !allowed.has(key))).toEqual(
            []
          )
        }
        const logged = JSON.stringify(written)
        expect(logged).not.toContain(OID)
        expect(logged).not.toContain('revision')
      }
    )

    test('writes the summary after the command is handled', async () => {
      const { handleMessage, logger } = setup({
        handlers: {
          submit: vi.fn(async () => {
            await observe('sns', 'publish', async () => ({}))

            return 'dispatched'
          })
        }
      })

      await handleMessage(message(exampleCommand()))

      expect(logger.info.mock.calls.map(([, text]) => text)).toEqual([
        'Command handled',
        expect.stringMatching(/^Request summary: /)
      ])
    })

    test('its calls use the command logger and metrics', async () => {
      const { handleMessage, logger, metrics } = setup({
        handlers: {
          submit: vi.fn(async () => {
            await observe('github', 'runs.list', async () => ({ status: 200 }))

            return 'dispatched'
          })
        }
      })

      await handleMessage(message(exampleCommand()))

      expect(logger.bindings).toHaveLength(1)
      expect(logger.debug.mock.calls[0][0].event.action).toBe(
        'github.runs.list'
      )
      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
        operation: 'github.runs.list',
        outcome: 'success'
      })
    })

    test('is a failure when a call failed, and still throws', async () => {
      const error = Object.assign(new Error('GitHub is down'), { status: 503 })
      const { handleMessage, logger } = setup({
        handlers: {
          submit: vi.fn(async () => {
            await observe('github', 'dispatch.submit.yml', async () => {
              throw error
            })
          })
        }
      })

      await expect(handleMessage(message(exampleCommand()))).rejects.toBe(
        error
      )

      expect(summaryLines(logger)).toHaveLength(1)
      expect(summaryLines(logger)[0][0].event.outcome).toBe('failure')
    })

    test('is a success when the handler fails after good calls', async () => {
      const { handleMessage, logger } = setup({
        handlers: {
          submit: vi.fn(async () => {
            await observe('sns', 'publish', async () => ({}))

            throw new Error('afterwards')
          })
        }
      })

      await expect(handleMessage(message(exampleCommand()))).rejects.toThrow(
        'afterwards'
      )

      expect(summaryLines(logger)).toHaveLength(1)
      expect(summaryLines(logger)[0][0].event.outcome).toBe('success')
    })

    test('writes none for a command whose handler made no calls', async () => {
      const { handleMessage, logger } = setup()

      await handleMessage(message(exampleCommand()))

      expect(summaryLines(logger)).toEqual([])
    })

    test.each([
      ['not JSON', { MessageId: 'm-2', Body: '{nope' }],
      ['a repository it is not for', message(exampleCommand({
        repository: 'DEFRA/elsewhere'
      }))]
    ])('writes none for a message that is %s', async (_name, body) => {
      const { handleMessage, logger } = setup()

      await handleMessage(body).catch(() => {})

      expect(summaryLines(logger)).toEqual([])
    })

    test('keeps the calls of two commands handled at once apart', async () => {
      const slowly = (ms) =>
        new Promise((resolve) => setTimeout(resolve, ms))
      const { handleMessage, logger } = setup({
        handlers: {
          submit: vi.fn(async () => {
            await observe('github', 'runs.list', () => slowly(8))
            await observe('github', 'runs.list', () => slowly(1))

            return 'dispatched'
          }),
          apply: vi.fn(async () => {
            await observe('sns', 'publish', () => slowly(2))

            return 'dispatched'
          })
        }
      })

      await Promise.all([
        handleMessage(message(exampleCommand())),
        handleMessage(message(exampleApply()))
      ])

      const texts = summaryLines(logger).map(([, text]) => text)
      expect(texts).toHaveLength(2)
      expect(texts.find((text) => text.includes('github'))).not.toContain('sns')
      expect(texts.find((text) => text.includes('sns'))).not.toContain(
        'github'
      )
    })
  })
})

describe('the commands consumer over an in-memory FIFO queue', () => {
  let consumer
  let queue

  function start ({ handlers } = {}) {
    queue = createFakeSqsQueue({ maxReceiveCount: 3 })

    const world = setup({ handlers })

    consumer = createCommandsConsumer({
      queueUrl: QUEUE_URL,
      sqs: queue,
      handling: {
        handlers: world.handlers,
        allowedRepositories: ALLOWED,
        handlerTimeoutMs: 30000,
        metrics: world.metrics
      },
      settings: { ...SETTINGS, errorPauseMs: 5 },
      logger: world.logger
    })
    consumer.start()

    return world
  }

  afterEach(async () => {
    await consumer?.stop()
  })

  test('a handled command is deleted from the queue, once', async () => {
    const world = start()
    const command = exampleCommand()

    queue.enqueue(command)

    await vi.waitFor(() => expect(queue.deleted).toEqual([command]))
    expect(world.handlers.submit).toHaveBeenCalledTimes(1)
    expect(queue.deadLetters).toEqual([])
  })

  test(
    'AC8: a command that fails three times is dead-lettered and not deleted',
    async () => {
      const handler = vi.fn().mockRejectedValue(new Error('GitHub is down'))

      start({ handlers: { submit: handler } })

      const command = exampleCommand()

      queue.enqueue(command)

      await vi.waitFor(() => expect(queue.deadLetters).toEqual([command]))
      expect(handler).toHaveBeenCalledTimes(3)
      expect(queue.deleted).toEqual([])
    }
  )

  test(
    'AC8: a command that fails once is redelivered ' +
      'and then deleted, with one effect',
    async () => {
      const handler = vi
        .fn()
        .mockRejectedValueOnce(new Error('blip'))
        .mockResolvedValue('dispatched')

      start({ handlers: { submit: handler } })

      const command = exampleCommand()

      queue.enqueue(command)

      await vi.waitFor(() => expect(queue.deleted).toEqual([command]))
      expect(handler).toHaveBeenCalledTimes(2)
      expect(queue.deadLetters).toEqual([])
    }
  )

  test.each([
    ['a message that is not JSON', '{nope'],
    ['a message that is not a command', { hello: 'world' }]
  ])(
    'AC8: %s is never handled and reaches the dead-letter queue',
    async (_name, body) => {
      const world = start()

      queue.enqueue(body)

      await vi.waitFor(() => expect(queue.deadLetters).toHaveLength(1))
      expect(
        Object.values(world.handlers).every(
          (handler) => !handler.mock.calls.length
        )
      ).toBe(true)
      expect(queue.deleted).toEqual([])
    }
  )

  test(
    'AC3: a duplicate delivery is handled twice, and the handler decides',
    async () => {
      const world = start()
      const command = exampleCommand()

      queue.enqueue(command)
      queue.enqueue(command)

      await vi.waitFor(() => expect(queue.deleted).toHaveLength(2))
      expect(world.handlers.submit).toHaveBeenCalledTimes(2)
    }
  )

  test(
    'stop resolves once polling has stopped, and a ' +
      'second stop is immediate',
    async () => {
      start()

      expect(consumer.isRunning).toBe(true)

      await consumer.stop()

      expect(consumer.isRunning).toBe(false)
      await expect(consumer.stop()).resolves.toBeUndefined()
    }
  )
})

describe('the commands consumer options and events', () => {
  function fakeLibrary () {
    const emitter = new EventEmitter()
    const created = []
    const status = { isRunning: false }
    const library = Object.assign(emitter, {
      status,
      start: vi.fn(() => {
        status.isRunning = true
      }),
      stop: vi.fn((options) => {
        status.isRunning = false
        library.stopOptions = options
        emitter.emit('stopped')
      })
    })

    return {
      library,
      created,
      createConsumer (options) {
        created.push(options)

        return library
      }
    }
  }

  function build () {
    const fake = fakeLibrary()
    const logger = createFakeLogger()
    const consumer = createCommandsConsumer({
      queueUrl: QUEUE_URL,
      sqs: {},
      handling: {
        handlers: {},
        allowedRepositories: ALLOWED,
        handlerTimeoutMs: 30000,
        metrics: createFakeMetrics()
      },
      settings: SETTINGS,
      logger,
      createConsumer: fake.createConsumer
    })

    return { fake, consumer, logger }
  }

  test('creates the consumer as DD14 and plan 7 say', () => {
    const { fake } = build()

    expect(fake.created[0]).toMatchObject({
      queueUrl: QUEUE_URL,
      batchSize: 1,
      suppressFifoWarning: true,
      alwaysAcknowledge: true,
      waitTimeSeconds: 20,
      visibilityTimeout: 60,
      handleMessageTimeout: 30000,
      pollingCompleteWaitTimeMs: 20000,
      authenticationErrorTimeout: 10000
    })
    expect(fake.created[0].handleMessage).toEqual(expect.any(Function))
  })

  test('the visibility timeout stays above the handler timeout', () => {
    const { fake } = build()

    expect(fake.created[0].visibilityTimeout * 1000).toBeGreaterThan(
      fake.created[0].handleMessageTimeout
    )
  })

  test(
    'takes the visibility timeout from the settings when given',
    () => {
      const fake = fakeLibrary()

      createCommandsConsumer({
        queueUrl: QUEUE_URL,
        sqs: {},
        handling: {
          handlers: {},
          allowedRepositories: ALLOWED,
          handlerTimeoutMs: 30000,
          metrics: createFakeMetrics()
        },
        settings: { ...SETTINGS, visibilityTimeoutSeconds: 1 },
        logger: createFakeLogger(),
        createConsumer: fake.createConsumer
      })

      expect(fake.created[0].visibilityTimeout).toBe(1)
    }
  )

  test('starts, and stops by aborting the long poll', async () => {
    const { fake, consumer } = build()

    consumer.start()

    expect(fake.library.start).toHaveBeenCalled()
    expect(consumer.isRunning).toBe(true)

    await consumer.stop()

    expect(fake.library.stopOptions).toEqual({ abort: true })
  })

  test('logs the library events with IDs and the failure only', () => {
    const { fake, logger } = build()

    fake.library.emit('error', new Error('queue gone'))
    fake.library.emit(
      'processing_error',
      new Error('wrapped', { cause: new Error('the cause') }),
      { MessageId: 'm-9', Body: 'SECRET DOCUMENT' }
    )
    fake.library.emit('timeout_error', new Error('too slow'), {
      MessageId: 'm-8'
    })

    expect(logger.error).toHaveBeenCalledWith(
      { message: 'queue gone' },
      'The commands queue failed'
    )
    expect(logger.warn).toHaveBeenCalledWith(
      { messageId: 'm-9', message: 'the cause' },
      expect.stringContaining('redelivered')
    )
    expect(logger.warn).toHaveBeenCalledWith(
      { messageId: 'm-8', message: 'too slow' },
      expect.stringContaining('timed out')
    )
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('SECRET')
  })

  test(
    'a processing error with no message and no cause is still logged',
    () => {
      const { fake, logger } = build()

      fake.library.emit('processing_error', new Error('plain'))

      expect(logger.warn).toHaveBeenCalledWith(
        { messageId: undefined, message: 'plain' },
        expect.any(String)
      )
    }
  )
})
