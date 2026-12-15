import {
  createCollector,
  currentCollector,
  runInScope,
  writeSummary
} from '../../../../../src/common/helpers/observability/call-collector.js'

const call = (action, durationMs, extra = {}) => ({
  action,
  durationMs,
  outcome: 'success',
  ...extra
})

describe('the call collector', () => {
  describe('summarising a scope', () => {
    test('has no summary when nothing was timed', () => {
      expect(createCollector().summary()).toBeNull()
    })

    test('gives each system its calls and its time', () => {
      const collector = createCollector()
      collector.record(call('github.runs.list', 120.4))
      collector.record(call('github.dispatch.apply.yml', 300))
      collector.record(call('sns.publish', 2))

      expect(collector.summary()).toEqual({
        outcome: 'success',
        message: 'Request summary: github 2 calls 420 ms; sns 1 call 2 ms'
      })
    })

    test('splits a system\'s reads by cache status, leaving out zeros', () => {
      const collector = createCollector()
      for (const cache of ['miss', 'miss', 'hit', 'shared']) {
        collector.record(call('github.contents.get', 10, { cache }))
      }

      expect(collector.summary().message).toBe(
        'Request summary: github 4 calls 40 ms (2 miss, 1 hit, 1 shared)'
      )
    })

    test('lists stages apart so time inside them is not counted twice', () => {
      const collector = createCollector()
      collector.record(call('stage.authorisation', 120))
      collector.record(call('sns.publish', 100))
      collector.record(call('stage.authorisation', 30))
      collector.record(call('stage.change_history', 40))

      expect(collector.summary().message).toBe(
        'Request summary: sns 1 call 100 ms; ' +
          'stages: authorisation 150 ms, change_history 40 ms'
      )
    })

    test('is a failure when any call failed, otherwise a success', () => {
      const collector = createCollector()
      collector.record(call('github.runs.list', 1))
      expect(collector.summary().outcome).toBe('success')

      collector.record(call('github.runs.list', 1, { outcome: 'failure' }))
      collector.record(call('github.runs.list', 1))
      expect(collector.summary().outcome).toBe('failure')
    })

    test('keeps what it was given to log and measure with', () => {
      const logger = {}
      const metrics = {}
      const collector = createCollector({ logger, metrics })

      expect(collector.logger).toBe(logger)
      expect(collector.metrics).toBe(metrics)
    })
  })

  describe('the current scope', () => {
    test('is none outside a scope', () => {
      expect(currentCollector()).toBeUndefined()
    })

    test('is the collector given to runInScope, past an await', async () => {
      const collector = createCollector()

      await runInScope(collector, async () => {
        await new Promise((resolve) => setTimeout(resolve, 1))
        expect(currentCollector()).toBe(collector)
      })

      expect(currentCollector()).toBeUndefined()
    })

    test('keeps messages that are handled at the same time apart', async () => {
      const seen = []
      const inScope = (name, delay) =>
        runInScope(createCollector({ logger: name }), async () => {
          await new Promise((resolve) => setTimeout(resolve, delay))
          seen.push(currentCollector().logger)
        })

      await Promise.all([inScope('a', 6), inScope('b', 1), inScope('c', 3)])

      expect(seen).toEqual(['b', 'c', 'a'])
    })
  })

  describe('writing the summary', () => {
    test('writes one info line with the contract fields, time in ns', () => {
      const logger = { info: vi.fn() }
      const collector = createCollector({ logger })
      collector.record(call('github.runs.list', 120))
      collector.record(call('github.runs.list', 80, { outcome: 'failure' }))

      writeSummary(collector, { durationMs: 250.123456789 })

      expect(logger.info).toHaveBeenCalledTimes(1)
      const [line, message] = logger.info.mock.calls[0]
      expect(line).toEqual({
        event: {
          action: 'request.summary',
          duration: 250_123_457,
          outcome: 'failure'
        }
      })
      expect(Number.isInteger(line.event.duration)).toBe(true)
      expect(message).toBe('Request summary: github 2 calls 200 ms')
      expect(JSON.stringify(line)).not.toMatch(/null|undefined/)
    })

    test('writes nothing for a scope with no calls', () => {
      const logger = { info: vi.fn() }

      writeSummary(createCollector({ logger }), { durationMs: 5 })

      expect(logger.info).not.toHaveBeenCalled()
    })

    test('uses the logger it is given over the scope\'s', () => {
      const scopeLogger = { info: vi.fn() }
      const logger = { info: vi.fn() }
      const collector = createCollector({ logger: scopeLogger })
      collector.record(call('sns.publish', 1))

      writeSummary(collector, { durationMs: 5, logger })

      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(scopeLogger.info).not.toHaveBeenCalled()
    })

    test('does not throw when the logger does', () => {
      const logger = {
        info: () => {
          throw new Error('down')
        }
      }
      const collector = createCollector({ logger })
      collector.record(call('sns.publish', 1))

      expect(() => writeSummary(collector, { durationMs: 5 })).not.toThrow()
    })
  })
})
