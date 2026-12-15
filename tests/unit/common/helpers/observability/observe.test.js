import {
  createCollector,
  runInScope
} from '../../../../../src/common/helpers/observability/call-collector.js'
import {
  observe
} from '../../../../../src/common/helpers/observability/observe.js'
import { config } from '../../../../../src/config.js'

const serviceLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn()
}))

vi.mock('../../../../../src/common/helpers/logging/logger.js', () => ({
  createLogger: () => serviceLogger
}))

const NS_PER_MS = 1_000_000

const failure = (properties) => Object.assign(new Error('x'), properties)

function fakeLogger () {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
}

function fakeMetrics () {
  return { millis: vi.fn(async () => {}), counter: vi.fn(async () => {}) }
}

// A call that takes `ms` on a clock the test controls, then answers `value`.
function clockedCalls () {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)

  return {
    takes: (ms, value) => async () => {
      now += ms
      return value
    },
    fails: (ms, error) => async () => {
      now += ms
      throw error
    }
  }
}

function lineOf (logger, level) {
  expect(logger[level]).toHaveBeenCalledTimes(1)
  return logger[level].mock.calls[0]
}

const allLevels = (logger) =>
  ['debug', 'info', 'warn'].flatMap((level) => logger[level].mock.calls)

describe('observe', () => {
  let logger
  let metrics
  let clock
  let unhandled

  beforeEach(() => {
    logger = fakeLogger()
    metrics = fakeMetrics()
    clock = clockedCalls()
    unhandled = vi.fn()
  })

  afterEach(() => {
    process.off('unhandledRejection', unhandled)
    vi.restoreAllMocks()
    config.set('log.slowCallMs', config.default('log.slowCallMs'))
  })

  describe('a call that succeeds', () => {
    test('returns the result and writes one debug line', async () => {
      const result = await observe(
        'github',
        'runs.list',
        clock.takes(250, { ok: true }),
        { logger, metrics }
      )

      expect(result).toEqual({ ok: true })
      expect(lineOf(logger, 'debug')).toEqual([
        {
          event: {
            action: 'github.runs.list',
            duration: 250 * NS_PER_MS,
            outcome: 'success'
          }
        },
        'github.runs.list success in 250 ms'
      ])
      expect(logger.info).not.toHaveBeenCalled()
      expect(logger.warn).not.toHaveBeenCalled()
    })

    test('defaults the slow call threshold to one second', () => {
      expect(config.get('log.slowCallMs')).toBe(1000)
    })

    test('writes info from the threshold up, debug below it', async () => {
      await observe('sns', 'publish', clock.takes(999), { logger, metrics })
      await observe('sns', 'publish', clock.takes(1000), { logger, metrics })

      expect(logger.debug).toHaveBeenCalledTimes(1)
      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(logger.info.mock.calls[0][0].event.duration).toBe(
        1000 * NS_PER_MS
      )
    })

    test('logs every call at info when the threshold is 0', async () => {
      config.set('log.slowCallMs', 0)

      await observe('sns', 'publish', clock.takes(0), { logger, metrics })

      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(logger.debug).not.toHaveBeenCalled()
    })

    test('keeps event.duration a whole number of nanoseconds', async () => {
      await observe('sns', 'publish', clock.takes(0.3333333), {
        logger,
        metrics
      })

      const [{ event }] = lineOf(logger, 'debug')
      expect(Number.isInteger(event.duration)).toBe(true)
      expect(event.duration).toBe(333_333)
    })

    test('leaves out every field that has no value, never null', async () => {
      await observe('sns', 'publish', clock.takes(1), { logger, metrics })

      const [line] = lineOf(logger, 'debug')
      expect(Object.keys(line)).toEqual(['event'])
      expect(Object.keys(line.event)).toEqual([
        'action',
        'duration',
        'outcome'
      ])
      expect(JSON.stringify(line)).not.toMatch(/null|undefined/)
    })

    test.each([200, 204, 304])(
      'counts a %i answer as a success and records the status',
      async (status) => {
        const response = { status }

        const result = await observe(
          'github',
          'runs.list',
          clock.takes(1, response),
          { logger, metrics }
        )

        expect(result).toBe(response)
        const [line] = lineOf(logger, 'debug')
        expect(line.event.outcome).toBe('success')
        expect(line.http).toEqual({ response: { status_code: status } })
      }
    )

    test('reads the status of an AWS SDK answer', async () => {
      await observe(
        'sns',
        'publish',
        clock.takes(1, { $metadata: { httpStatusCode: 200 } }),
        { logger, metrics }
      )

      expect(lineOf(logger, 'debug')[0].http).toEqual({
        response: { status_code: 200 }
      })
    })

    test('counts an answer the call site expects as a success', async () => {
      await observe('github', 'runs.list', clock.takes(1, { status: 404 }), {
        logger,
        metrics,
        isExpectedStatus: (status) => status === 404
      })

      const [line] = lineOf(logger, 'debug')
      expect(line.event.outcome).toBe('success')
      expect(line.http.response.status_code).toBe(404)
      expect(logger.warn).not.toHaveBeenCalled()
    })

    test('ignores a status that is not a whole HTTP status', async () => {
      await observe('sns', 'publish', clock.takes(1, { status: 'active' }), {
        logger,
        metrics
      })

      const [line] = lineOf(logger, 'debug')
      expect(line.http).toBeUndefined()
    })

    test('gives the call a record for its cache status', async () => {
      await observe(
        'github',
        'contents.get',
        async (call) => {
          expect(call).toEqual({})
          return 'x'
        },
        { logger, metrics }
      )
    })
  })

  describe('an answer that is a failure', () => {
    test('warns with the status and returns the answer', async () => {
      const response = { status: 503 }

      const result = await observe(
        'github',
        'runs.list',
        clock.takes(5, response),
        { logger, metrics }
      )

      expect(result).toBe(response)
      expect(lineOf(logger, 'warn')).toEqual([
        {
          event: {
            action: 'github.runs.list',
            duration: 5 * NS_PER_MS,
            outcome: 'failure',
            reason: 'http_error'
          },
          http: { response: { status_code: 503 } }
        },
        'github.runs.list failure in 5 ms'
      ])
    })
  })

  describe('a call that fails', () => {
    test('rethrows the original error, unchanged, after a warn', async () => {
      const error = new RangeError('secret detail: Bearer abc.def.ghi')
      error.code = 'E_SECRET'

      await expect(
        observe('sns', 'publish', clock.fails(7, error), {
          logger,
          metrics
        })
      ).rejects.toBe(error)

      const [line, message] = lineOf(logger, 'warn')
      expect(line).toEqual({
        event: {
          action: 'sns.publish',
          duration: 7 * NS_PER_MS,
          outcome: 'failure',
          reason: 'error'
        },
        error: { type: 'RangeError', code: 'E_SECRET' }
      })
      expect(message).toBe('sns.publish failure in 7 ms')
    })

    test('never logs the error message, stack or cause', async () => {
      const error = new Error('token=abc123 for jo@example.com', {
        cause: new Error('inner secret')
      })

      await observe('sns', 'publish', clock.fails(1, error), {
        logger,
        metrics
      }).catch(() => {})

      const logged = JSON.stringify(allLevels(logger))
      expect(logged).not.toContain('abc123')
      expect(logged).not.toContain('example.com')
      expect(logged).not.toContain('inner secret')
      expect(logged).not.toContain('stack')
    })

    test('treats a call that throws at once as a failure', async () => {
      const error = new Error('sync')

      await expect(
        observe(
          'sns',
          'publish',
          () => {
            throw error
          },
          { logger, metrics }
        )
      ).rejects.toBe(error)

      expect(lineOf(logger, 'warn')[0].event.outcome).toBe('failure')
    })

    test.each([
      ['a timeout', failure({ name: 'TimeoutError' }), 'timeout'],
      ['a timed out socket', failure({ code: 'ETIMEDOUT' }), 'timeout'],
      [
        'a connect timeout',
        new TypeError('fetch failed', {
          cause: { code: 'UND_ERR_CONNECT_TIMEOUT' }
        }),
        'timeout'
      ],
      ['an abort', failure({ name: 'AbortError' }), 'aborted'],
      ['a refused connection', failure({ code: 'ECONNREFUSED' }), 'network'],
      [
        'a reset connection in the cause',
        new TypeError('x', { cause: { code: 'ECONNRESET' } }),
        'network'
      ],
      [
        'a fetch that failed, whose message alone says nothing',
        new TypeError('fetch failed'),
        'error'
      ],
      [
        'a fetch that failed on a refused connection',
        new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }),
        'network'
      ],
      ['an error with an HTTP status', failure({ status: 400 }), 'http_error'],
      ['anything else', new Error('x'), 'error']
    ])('gives %s the reason %s', async (_name, error, reason) => {
      await observe('github', 'runs.list', clock.fails(1, error), {
        logger,
        metrics
      }).catch(() => {})

      expect(lineOf(logger, 'warn')[0].event.reason).toBe(reason)
    })

    describe('when Octokit wraps the failure', () => {
      // Octokit reports a request that got no answer as its own error with
      // status 500, and the real failure in `cause`.
      const wrapped = (cause) =>
        failure({ name: 'RequestError', status: 500, cause })

      test('finds a timeout in the cause and gives it no status', async () => {
        const timeout = failure({ name: 'TimeoutError', code: 'ETIMEDOUT' })

        await observe('github', 'runs.list', clock.fails(1, wrapped(timeout)), {
          logger,
          metrics
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('timeout')
        expect(line.http).toBeUndefined()
        expect(line.error).toEqual({ type: 'RequestError', code: 'ETIMEDOUT' })
      })

      test('finds a timeout two causes down', async () => {
        const deep = wrapped(
          new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } })
        )

        await observe('github', 'runs.list', clock.fails(1, deep), {
          logger,
          metrics
        }).catch(() => {})

        expect(lineOf(logger, 'warn')[0].event.reason).toBe('timeout')
      })

      test('gives an abort Octokit marked as 500 no status', async () => {
        const abort = failure({ name: 'AbortError', status: 500 })

        await observe('github', 'runs.list', clock.fails(1, abort), {
          logger,
          metrics
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('aborted')
        expect(line.http).toBeUndefined()
      })

      test('finds a dropped connection in the cause, no status', async () => {
        const dropped = wrapped(
          new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
        )

        await observe('github', 'runs.list', clock.fails(1, dropped), {
          logger,
          metrics
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('network')
        expect(line.http).toBeUndefined()
      })

      test('keeps the status of an error that holds a response', async () => {
        const answered = failure({
          name: 'HttpError',
          status: 502,
          response: { status: 502 }
        })

        await observe('github', 'runs.list', clock.fails(1, answered), {
          logger,
          metrics
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('http_error')
        expect(line.http.response.status_code).toBe(502)
      })

      test('reads the status of an AWS SDK error', async () => {
        const refused = failure({
          name: 'ThrottlingException',
          $metadata: { httpStatusCode: 429 }
        })

        await observe('sns', 'publish', clock.fails(1, refused), {
          logger,
          metrics
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('http_error')
        expect(line.http.response.status_code).toBe(429)
        expect(line.error).toEqual({ type: 'ThrottlingException' })
      })

      test('stops at a cause that points back to its error', async () => {
        const loop = failure({ name: 'RequestError' })
        loop.cause = loop

        await expect(
          observe('github', 'runs.list', clock.fails(1, loop), {
            logger,
            metrics
          })
        ).rejects.toBe(loop)

        expect(lineOf(logger, 'warn')[0].event.reason).toBe('error')
      })

      test('looks at the error and two causes, no further', async () => {
        const timedOutAt = (depth) =>
          depth === 0
            ? { code: 'ETIMEDOUT' }
            : failure({ cause: timedOutAt(depth - 1) })

        await observe('github', 'runs.list', clock.fails(1, timedOutAt(2)), {
          logger,
          metrics
        }).catch(() => {})
        await observe('github', 'runs.list', clock.fails(1, timedOutAt(3)), {
          logger,
          metrics
        }).catch(() => {})

        const reasons = logger.warn.mock.calls.map(([x]) => x.event.reason)
        expect(reasons).toEqual(['timeout', 'error'])
      })

      test('logs an unrecognised cause behind a 500 as the 500', async () => {
        const unknown = wrapped(failure({ name: 'SomethingElse' }))

        await observe('github', 'runs.list', clock.fails(1, unknown), {
          logger,
          metrics
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('http_error')
        expect(line.http.response.status_code).toBe(500)
      })

      test('never reads the status of a cause', async () => {
        const answered = failure({
          name: 'RequestError',
          cause: failure({
            status: 502,
            statusCode: 502,
            $metadata: { httpStatusCode: 503 }
          })
        })

        await observe('github', 'runs.list', clock.fails(1, answered), {
          logger,
          metrics
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('error')
        expect(line.http).toBeUndefined()
      })

      test('reads an AWS status from the error, after its status', async () => {
        const aws = failure({ $metadata: { httpStatusCode: 503 } })
        const both = failure({
          status: 429,
          $metadata: { httpStatusCode: 500 }
        })

        await observe('sns', 'publish', clock.fails(1, aws), {
          logger,
          metrics
        }).catch(() => {})
        await observe('sns', 'publish', clock.fails(1, both), {
          logger,
          metrics
        }).catch(() => {})

        expect(
          logger.warn.mock.calls.map(
            ([line]) => line.http.response.status_code
          )
        ).toEqual([503, 429])
      })

      test('takes no AWS status from an invalid status first', async () => {
        const odd = failure({
          status: 'ok',
          $metadata: { httpStatusCode: 500 }
        })

        await observe('sns', 'publish', clock.fails(1, odd), {
          logger,
          metrics
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('error')
        expect(line.http).toBeUndefined()
      })
    })

    describe('a status the error carries', () => {
      const throwing = (status) => failure({ name: 'RequestError', status })

      test('is a success only when isExpectedStatus says so', async () => {
        const notModified = throwing(304)

        await expect(
          observe('github', 'contents.get', clock.fails(2, notModified), {
            logger,
            metrics,
            isExpectedStatus: (status) => status === 304
          })
        ).rejects.toBe(notModified)

        const [line] = lineOf(logger, 'debug')
        expect(line.event.outcome).toBe('success')
        expect(line.http.response.status_code).toBe(304)
        expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
          operation: 'github.contents.get',
          outcome: 'success'
        })
      })

      test('is a failure when isExpectedStatus says no', async () => {
        await observe('github', 'contents.get', clock.fails(2, throwing(404)), {
          logger,
          metrics,
          isExpectedStatus: (status) => status === 304
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('http_error')
        expect(line.http.response.status_code).toBe(404)
      })

      test.each([304, 404])(
        'is a failure when nothing says %i is expected',
        async (status) => {
          const thrown = clock.fails(2, throwing(status))

          await observe('github', 'contents.get', thrown, {
            logger,
            metrics
          }).catch(() => {})

          expect(lineOf(logger, 'warn')[0].event.outcome).toBe('failure')
        }
      )
    })

    test('records the error status and a numeric code as text', async () => {
      const error = Object.assign(new Error('x'), { status: 400, code: 7 })

      await observe('github', 'runs.list', clock.fails(1, error), {
        logger,
        metrics
      }).catch(() => {})

      const [line] = lineOf(logger, 'warn')
      expect(line.http.response.status_code).toBe(400)
      expect(line.error).toEqual({ type: 'Error', code: '7' })
    })

    test('never takes the status of an error of our own', async () => {
      const own = failure({
        statusCode: 502,
        output: { statusCode: 502 },
        cause: failure({ statusCode: 503 })
      })

      await observe('github', 'runs.list', clock.fails(1, own), {
        logger,
        metrics,
        isExpectedStatus: () => true
      }).catch(() => {})

      const [line] = lineOf(logger, 'warn')
      expect(line.event.reason).toBe('error')
      expect(line.http).toBeUndefined()
    })

    test('reads the code from the cause, and a number as text', async () => {
      const fromCause = new TypeError('x', { cause: { code: 'ENOTFOUND' } })

      await observe('github', 'runs.list', clock.fails(1, fromCause), {
        logger,
        metrics
      }).catch(() => {})

      expect(lineOf(logger, 'warn')[0].error).toEqual({
        type: 'TypeError',
        code: 'ENOTFOUND'
      })
    })

    describe('what an error may say about itself', () => {
      test('leaves out a name and code that are not plain tokens', async () => {
        const error = failure({
          name: 'Bad name: jo@example.com',
          code: 'x'.repeat(81)
        })

        await observe('sns', 'publish', clock.fails(1, error), {
          logger,
          metrics
        }).catch(() => {})

        expect(lineOf(logger, 'warn')[0].error).toBeUndefined()
      })

      test('keeps a name and a code that are plain tokens', async () => {
        const error = failure({ name: 'AWS.SimpleQueueService', code: 'E-1$' })

        await observe('sns', 'publish', clock.fails(1, error), {
          logger,
          metrics
        }).catch(() => {})

        expect(lineOf(logger, 'warn')[0].error).toEqual({
          type: 'AWS.SimpleQueueService',
          code: 'E-1$'
        })
      })

      test('leaves out a code that is neither text nor a number', async () => {
        const error = failure({ code: { path: '/teams/alice' } })

        await observe('sns', 'publish', clock.fails(1, error), {
          logger,
          metrics
        }).catch(() => {})

        expect(lineOf(logger, 'warn')[0].error).toEqual({ type: 'Error' })
      })
    })

    describe('a timeout that carries the legacy numeric code', () => {
      // `AbortSignal.timeout` rejects with a DOMException whose `code` is the
      // meaningless legacy number 23.
      const domTimeout = () => new DOMException('timed out', 'TimeoutError')

      test('logs the type and no code', async () => {
        expect(domTimeout().code).toBe(23)

        await observe('github', 'runs.list', clock.fails(1, domTimeout()), {
          logger,
          metrics
        }).catch(() => {})

        const [line] = lineOf(logger, 'warn')
        expect(line.event.reason).toBe('timeout')
        expect(line.error).toEqual({ type: 'TimeoutError' })
      })

      test('logs no code when Octokit wraps it', async () => {
        const wrapped = failure({
          name: 'RequestError',
          status: 500,
          cause: domTimeout()
        })

        await observe('github', 'runs.list', clock.fails(1, wrapped), {
          logger,
          metrics
        }).catch(() => {})

        expect(lineOf(logger, 'warn')[0].error).toEqual({
          type: 'RequestError'
        })
      })

      test('takes the code of a timeout only from text', async () => {
        const numeric = failure({ name: 'TimeoutError', code: 23 })
        const text = failure({ name: 'TimeoutError', code: 'ETIMEDOUT' })

        await observe('github', 'runs.list', clock.fails(1, numeric), {
          logger,
          metrics
        }).catch(() => {})
        await observe('github', 'runs.list', clock.fails(1, text), {
          logger,
          metrics
        }).catch(() => {})

        expect(logger.warn.mock.calls.map(([line]) => line.error)).toEqual([
          { type: 'TimeoutError' },
          { type: 'TimeoutError', code: 'ETIMEDOUT' }
        ])
      })

      test('logs no numeric code on any DOMException', async () => {
        const abort = new DOMException('stopped', 'AbortError')

        await observe('github', 'runs.list', clock.fails(1, abort), {
          logger,
          metrics
        }).catch(() => {})

        expect(lineOf(logger, 'warn')[0].error).toEqual({ type: 'AbortError' })
      })
    })

    test('copes with a thrown value that is not an error', async () => {
      await expect(
        observe('sns', 'publish', clock.fails(1, 'plain string'), {
          logger,
          metrics
        })
      ).rejects.toBe('plain string')

      expect(lineOf(logger, 'warn')[0]).toEqual({
        event: {
          action: 'sns.publish',
          duration: NS_PER_MS,
          outcome: 'failure',
          reason: 'error'
        }
      })
    })
  })

  describe('a read through a cache', () => {
    test.each(['hit', 'miss', 'shared'])(
      'says cache_%s in event.reason on a success',
      async (status) => {
        await observe(
          'github',
          'contents.get',
          async (call) => {
            call.cache = status
          },
          { logger, metrics }
        )

        expect(lineOf(logger, 'debug')[0].event.reason).toBe(`cache_${status}`)
      }
    )

    test.each(['user/alice', 'cache_hit', 'HIT', 7, {}])(
      'discards an unknown cache value (%j) so it never reaches event.reason',
      async (value) => {
        await observe(
          'github',
          'contents.get',
          async (call) => {
            call.cache = value
          },
          { logger, metrics }
        )

        const [line] = lineOf(logger, 'debug')
        expect(line.event).not.toHaveProperty('reason')
        expect(JSON.stringify(line)).not.toContain('cache_')
      }
    )

    test('records metrics for a call with an unknown cache value', async () => {
      await observe(
        'github',
        'contents.get',
        async (call) => {
          call.cache = 'hit/other'
        },
        { logger, metrics }
      )

      expect(metrics.millis).toHaveBeenCalledTimes(1)
      expect(metrics.counter).toHaveBeenCalledTimes(1)
    })

    test('gives the failure reason, not the cache status', async () => {
      await observe(
        'github',
        'contents.get',
        async (call) => {
          call.cache = 'shared'
          throw failure({ code: 'ECONNRESET' })
        },
        { logger, metrics }
      ).catch(() => {})

      expect(lineOf(logger, 'warn')[0].event.reason).toBe('network')
    })
  })

  describe('metrics', () => {
    test('records duration and count by operation and outcome', async () => {
      await observe('github', 'dispatch.apply.yml', clock.takes(40), {
        logger,
        metrics
      })

      const dimensions = {
        operation: 'github.dispatch.apply.yml',
        outcome: 'success'
      }
      expect(metrics.millis).toHaveBeenCalledWith(
        'callDuration',
        40,
        dimensions
      )
      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, dimensions)
    })

    test('records a whole number of milliseconds', async () => {
      await observe('sns', 'publish', clock.takes(2.6), { logger, metrics })

      expect(metrics.millis).toHaveBeenCalledWith(
        'callDuration',
        3,
        expect.any(Object)
      )
    })

    test('records a failure with the outcome failure', async () => {
      await observe('sns', 'publish', clock.fails(3, new Error('x')), {
        logger,
        metrics
      }).catch(() => {})

      const dimensions = { operation: 'sns.publish', outcome: 'failure' }
      expect(metrics.millis).toHaveBeenCalledWith('callDuration', 3, dimensions)
      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, dimensions)
    })

    test.each(['hit', 'shared'])(
      'records nothing for a cache_%s read, which skipped the other system',
      async (status) => {
        await observe(
          'github',
          'contents.get',
          async (call) => {
            call.cache = status
          },
          { logger, metrics }
        )

        expect(metrics.millis).not.toHaveBeenCalled()
        expect(metrics.counter).not.toHaveBeenCalled()
      }
    )

    test('records a cache_miss, which reached the other system', async () => {
      await observe(
        'github',
        'contents.get',
        async (call) => {
          call.cache = 'miss'
        },
        { logger, metrics }
      )

      expect(metrics.millis).toHaveBeenCalledTimes(1)
      expect(metrics.counter).toHaveBeenCalledTimes(1)
    })

    test('uses the scope\'s metrics client when none is given', async () => {
      await runInScope(createCollector({ logger, metrics }), () =>
        observe('sns', 'publish', clock.takes(2))
      )

      expect(metrics.millis).toHaveBeenCalledWith('callDuration', 2, {
        operation: 'sns.publish',
        outcome: 'success'
      })
    })

    test('prefers the metrics client the caller gives', async () => {
      const scoped = fakeMetrics()

      await runInScope(createCollector({ logger, metrics: scoped }), () =>
        observe('sns', 'publish', clock.takes(2), { metrics })
      )

      expect(metrics.millis).toHaveBeenCalledTimes(1)
      expect(scoped.millis).not.toHaveBeenCalled()
    })

    test('records nothing but still logs with no metrics client', async () => {
      await expect(
        observe('sns', 'publish', clock.takes(2, 'value'), { logger })
      ).resolves.toBe('value')

      expect(logger.debug).toHaveBeenCalledTimes(1)
    })
  })

  describe('when the telemetry itself fails', () => {
    const boom = () => {
      throw new Error('sink down')
    }

    test('leaves the result alone when the logger throws', async () => {
      logger.debug.mockImplementation(boom)

      await expect(
        observe('sns', 'publish', clock.takes(1, 'value'), { logger, metrics })
      ).resolves.toBe('value')
    })

    test('leaves the error alone when the logger throws', async () => {
      logger.warn.mockImplementation(boom)
      const error = new Error('original')

      await expect(
        observe('sns', 'publish', clock.fails(1, error), { logger, metrics })
      ).rejects.toBe(error)
    })

    test('leaves the result alone when the metrics sink throws', async () => {
      metrics.millis.mockImplementation(boom)

      await expect(
        observe('sns', 'publish', clock.takes(1, 'value'), { logger, metrics })
      ).resolves.toBe('value')
      expect(logger.debug).toHaveBeenCalledTimes(1)
    })

    test('leaves the result alone when the metrics sink rejects', async () => {
      process.on('unhandledRejection', unhandled)
      metrics.millis.mockRejectedValue(new Error('flush failed'))
      metrics.counter.mockRejectedValue(new Error('flush failed'))

      await expect(
        observe('sns', 'publish', clock.takes(1, 'value'), { logger, metrics })
      ).resolves.toBe('value')
      await new Promise((resolve) => setImmediate(resolve))

      expect(unhandled).not.toHaveBeenCalled()
    })

    test('still reports to the scope when the logger throws', async () => {
      logger.debug.mockImplementation(boom)
      const collector = createCollector()

      await runInScope(collector, () =>
        observe('sns', 'publish', clock.takes(1), { logger, metrics })
      )

      expect(collector.summary().message).toContain('sns 1 call')
    })
  })

  describe('where the line goes', () => {
    test('uses the service logger with no scope or logger', async () => {
      await observe('sns', 'publish', clock.takes(1), { metrics })

      expect(serviceLogger.debug).toHaveBeenCalledTimes(1)
    })

    test('uses the scope\'s logger inside a handled message', async () => {
      const commandLogger = fakeLogger()

      await runInScope(createCollector({ logger: commandLogger }), () =>
        observe('sns', 'publish', clock.takes(1), { metrics })
      )

      expect(commandLogger.debug).toHaveBeenCalledTimes(1)
      expect(serviceLogger.debug).not.toHaveBeenCalled()
    })

    test('prefers the logger the caller gives', async () => {
      const commandLogger = fakeLogger()

      await runInScope(createCollector({ logger: commandLogger }), () =>
        observe('sns', 'publish', clock.takes(1), { logger, metrics })
      )

      expect(logger.debug).toHaveBeenCalledTimes(1)
      expect(commandLogger.debug).not.toHaveBeenCalled()
    })
  })

  describe('reporting to the scope', () => {
    test('counts each call, with its cache status, in the scope', async () => {
      const collector = createCollector({ logger })

      await runInScope(collector, async () => {
        await observe('github', 'runs.list', clock.takes(100), { metrics })
        await observe(
          'github',
          'runs.list',
          async (call) => {
            call.cache = 'hit'
          },
          { metrics }
        )
      })

      expect(collector.summary().message).toBe(
        'Request summary: github 2 calls 100 ms (1 hit)'
      )
    })

    test('does not mix the calls of overlapping messages', async () => {
      const first = createCollector({ logger })
      const second = createCollector({ logger })
      const slowly = (ms) => async () => {
        await new Promise((resolve) => setTimeout(resolve, ms))
      }

      await Promise.all([
        runInScope(first, async () => {
          await observe('github', 'runs.list', slowly(5), { metrics })
          await observe('github', 'runs.list', slowly(1), { metrics })
        }),
        runInScope(second, async () => {
          await observe('sns', 'publish', slowly(2), { metrics })
        })
      ])

      expect(first.summary().message).toMatch(
        /^Request summary: github 2 calls/
      )
      expect(first.summary().message).not.toContain('sns')
      expect(second.summary().message).toMatch(
        /^Request summary: sns 1 call /
      )
    })

    test('works with no scope at all', async () => {
      await expect(
        observe('sns', 'publish', clock.takes(1, 'value'), { logger, metrics })
      ).resolves.toBe('value')
    })
  })

  describe('a name that is not a system and an operation', () => {
    // The warning is given once per process, so each test loads a fresh copy.
    async function freshObserve () {
      vi.resetModules()
      const module = await import(
        '../../../../../src/common/helpers/observability/observe.js'
      )
      return module.observe
    }

    test.each([
      ['an upper case operation', 'github', 'Runs.List'],
      ['a space', 'github', 'runs list'],
      ['an empty operation', 'github', ''],
      ['an empty system', '', 'runs.list'],
      ['a missing operation', 'github', undefined],
      ['a path', 'github', '/teams/alice'],
      ['a trailing dot', 'github', 'runs.'],
      ['a dotted system', 'a.b', 'get'],
      ['a Symbol system', Symbol('github'), 'runs.list'],
      ['a Symbol operation', 'github', Symbol('runs.list')]
    ])(
      'runs the call and logs it as invalid for %s',
      async (_name, system, operation) => {
        const observeOnce = await freshObserve()
        const fn = vi.fn(async () => 'answer')

        await expect(
          observeOnce(system, operation, fn, { logger, metrics })
        ).resolves.toBe('answer')

        expect(fn).toHaveBeenCalledTimes(1)
        const [line] = lineOf(logger, 'debug')
        expect(line.event.action).toBe(
          system === 'github' ? 'github.invalid' : 'unknown.invalid'
        )
        expect(metrics.millis).toHaveBeenCalledWith(
          'callDuration',
          expect.any(Number),
          { operation: line.event.action, outcome: 'success' }
        )
      }
    )

    test('still rethrows the error of the call', async () => {
      const observeOnce = await freshObserve()
      const error = new Error('x')

      await expect(
        observeOnce('github', 'Bad Name', clock.fails(1, error), {
          logger,
          metrics
        })
      ).rejects.toBe(error)

      const failureLines = logger.warn.mock.calls.filter(
        ([line]) => typeof line === 'object'
      )
      expect(failureLines).toHaveLength(1)
      expect(failureLines[0][0].event.action).toBe('github.invalid')
    })

    test('warns once, without the name it was given', async () => {
      const observeOnce = await freshObserve()
      const warnings = () =>
        logger.warn.mock.calls.filter(([line]) => typeof line === 'string')

      await observeOnce('github', 'secret/jo@example.com', async () => 1, {
        logger
      })
      await observeOnce('github', 'Other Bad', async () => 1, { logger })

      expect(warnings()).toHaveLength(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(
        'example.com'
      )
      expect(logger.debug).toHaveBeenCalledTimes(2)
    })

    test('warns through the scope\'s logger, then the service\'s', async () => {
      vi.resetModules()
      const fresh = await import(
        '../../../../../src/common/helpers/observability/observe.js'
      )
      const scope = await import(
        '../../../../../src/common/helpers/observability/call-collector.js'
      )
      const scoped = fakeLogger()
      serviceLogger.warn.mockClear()

      await scope.runInScope(scope.createCollector({ logger: scoped }), () =>
        fresh.observe('github', 'Bad', async () => 1, { metrics })
      )

      expect(scoped.warn).toHaveBeenCalledTimes(1)
      expect(serviceLogger.warn).not.toHaveBeenCalled()

      const again = await freshObserve()
      await again('github', 'Bad', async () => 1, { metrics })

      expect(serviceLogger.warn).toHaveBeenCalledTimes(1)
    })

    test('does not warn for a valid name', async () => {
      const observeOnce = await freshObserve()

      await observeOnce('github', 'dispatch.apply.yml', async () => 1, {
        logger
      })

      expect(logger.warn).not.toHaveBeenCalled()
    })

    test('runs the call when the warning cannot be written', async () => {
      const observeOnce = await freshObserve()
      logger.warn.mockImplementation(() => {
        throw new Error('logger down')
      })

      await expect(
        observeOnce('github', 'Bad', async () => 'answer', { logger })
      ).resolves.toBe('answer')
    })
  })
})
