import { AsyncLocalStorage } from 'node:async_hooks'

const NS_PER_MS = 1_000_000
const STAGE = 'stage'
const CACHE_ORDER = ['miss', 'hit', 'shared']

const storage = new AsyncLocalStorage()

const roundMs = (ms) => Math.round(ms)

function plural (count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

function systemOf (action) {
  return action.split('.')[0]
}

function newSystem () {
  return { calls: 0, durationMs: 0, cache: { miss: 0, hit: 0, shared: 0 } }
}

function describeSystem (name, system) {
  const cache = CACHE_ORDER.filter((status) => system.cache[status] > 0)
    .map((status) => `${system.cache[status]} ${status}`)
    .join(', ')

  return (
    `${name} ${plural(system.calls, 'call')} ${roundMs(system.durationMs)} ms` +
    (cache ? ` (${cache})` : '')
  )
}

function describeStages (stages) {
  const parts = [...stages].map(
    ([name, durationMs]) => `${name} ${roundMs(durationMs)} ms`
  )

  return parts.length > 0 ? [`stages: ${parts.join(', ')}`] : []
}

/**
 * What one scope (here, one handled queue message) has seen of the calls timed
 * by `observe`. Systems and stages are kept apart so time inside a stage is
 * never counted twice. The scope also says which logger and metrics client its
 * calls use, because the worker has no module-level metrics client: it is
 * passed in.
 * @param {{ logger?: object, metrics?: object }} [scope]
 */
function createCollector ({ logger, metrics } = {}) {
  const systems = new Map()
  const stages = new Map()
  let calls = 0
  let failed = false

  function record ({ action, durationMs, outcome, cache }) {
    calls += 1
    failed ||= outcome === 'failure'

    if (systemOf(action) === STAGE) {
      const stage = action.slice(STAGE.length + 1)
      stages.set(stage, (stages.get(stage) ?? 0) + durationMs)
      return
    }

    const name = systemOf(action)
    const system = systems.get(name) ?? newSystem()
    system.calls += 1
    system.durationMs += durationMs
    if (cache) {
      system.cache[cache] += 1
    }
    systems.set(name, system)
  }

  // The summary line's outcome and message, or null when nothing was timed.
  function summary () {
    if (calls === 0) {
      return null
    }

    const parts = [
      ...[...systems].map(([name, system]) => describeSystem(name, system)),
      ...describeStages(stages)
    ]

    return {
      outcome: failed ? 'failure' : 'success',
      message: `Request summary: ${parts.join('; ')}`
    }
  }

  return { logger, metrics, record, summary }
}

/** Makes `collector` the one `observe` reports to while `fn` runs. */
function runInScope (collector, fn) {
  return storage.run(collector, fn)
}

function currentCollector () {
  return storage.getStore()
}

/**
 * Writes the scope's one `info` summary line: each system's calls and time,
 * then the stages, with the whole scope's time in `event.duration`. A scope
 * with no calls writes nothing. A logger that throws is ignored: the work the
 * scope timed is already done.
 * @param {ReturnType<typeof createCollector>} collector
 * @param {{ durationMs: number, logger?: object }} scope
 */
function writeSummary (collector, { durationMs, logger = collector.logger }) {
  try {
    const summary = collector.summary()

    if (summary) {
      logger.info(
        {
          event: {
            action: 'request.summary',
            duration: Math.round(durationMs * NS_PER_MS),
            outcome: summary.outcome
          }
        },
        summary.message
      )
    }
  } catch {
    // Telemetry never breaks what it measures.
  }
}

export {
  createCollector,
  currentCollector,
  runInScope,
  writeSummary
}
