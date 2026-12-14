import { config } from '../../../config.js'
import { createLogger } from '../logging/logger.js'
import { currentCollector } from './call-collector.js'

const NS_PER_MS = 1_000_000
const HTTP_STATUS_MIN = 100
const HTTP_STATUS_MAX = 599
const HTTP_ERROR_MIN = 400
// How far down an error's causes to look: Octokit wraps a fetch failure once,
// and fetch wraps the socket error once more.
const MAX_CAUSE_DEPTH = 5
// What a cache read answered from, which decides what the other system saw.
const NOT_REACHED = new Set(['hit', 'shared'])

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT'
])
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_SOCKET'
])

// Telemetry never breaks the call it measures.
function safely (report) {
  try {
    report()
  } catch {
    // Nothing to do: there is no better place to say a report failed.
  }
}

const isHttpStatus = (value) =>
  Number.isInteger(value) &&
  value >= HTTP_STATUS_MIN &&
  value <= HTTP_STATUS_MAX

// The error, then what it wraps. Octokit reports a timeout or a dropped
// connection as its own `RequestError` with the real failure in `cause`, so a
// reason read from the top error alone would call every one of them `error`.
function causeChain (error) {
  const chain = []

  for (
    let next = error;
    next && chain.length < MAX_CAUSE_DEPTH && !chain.includes(next);
    next = next.cause
  ) {
    chain.push(next)
  }

  return chain
}

// The other system's HTTP status: from the answer (Octokit's `status`, the AWS
// SDK's `$metadata.httpStatusCode`) or from an error that holds an answer. An
// error that wraps a cause and holds no response is Octokit's stand-in for a
// request that never got one (it sets `status` 500), so it has no status.
function statusOf (value) {
  const status =
    value?.response?.status ??
    value?.$metadata?.httpStatusCode ??
    (value?.cause ? undefined : value?.status)

  return isHttpStatus(status) ? status : undefined
}

const codeOf = (error) => error?.code ?? error?.cause?.code

const isTimeout = (error) =>
  error?.name === 'TimeoutError' || TIMEOUT_CODES.has(error?.code)

const isAbort = (error) => error?.name === 'AbortError'

const isNetwork = (error) =>
  NETWORK_CODES.has(error?.code) ||
  (error instanceof TypeError && error.message === 'fetch failed')

// Only the kind of error ever reaches a log line, never its message, stack or
// cause, which can echo what was sent or asked for.
function loggableError (error) {
  const type = typeof error?.name === 'string' ? error.name : undefined
  const code = codeOf(error)

  if (!type && code === undefined) {
    return undefined
  }

  return {
    ...(type && { type }),
    ...(code !== undefined && { code: String(code) })
  }
}

// A timeout or an abort means no answer arrived, whatever status a library
// gave the error, so those carry no status.
function judgeFailure (error) {
  const chain = causeChain(error)
  const failure = { outcome: 'failure', error: loggableError(error) }

  if (chain.some(isTimeout)) {
    return { ...failure, reason: 'timeout' }
  }

  if (chain.some(isAbort)) {
    return { ...failure, reason: 'aborted' }
  }

  const status = statusOf(error)

  if (status !== undefined) {
    return { ...failure, reason: 'http_error', status }
  }

  return { ...failure, reason: chain.some(isNetwork) ? 'network' : 'error' }
}

function judge ({ failed, error, result, call, isExpectedStatus }) {
  if (failed) {
    return judgeFailure(error)
  }

  const status = statusOf(result)

  if (status !== undefined && !isExpectedStatus(status)) {
    return { outcome: 'failure', reason: 'http_error', status }
  }

  return {
    outcome: 'success',
    reason: call.cache ? `cache_${call.cache}` : undefined,
    status
  }
}

function levelFor (outcome, durationMs) {
  if (outcome === 'failure') {
    return 'warn'
  }

  return durationMs >= config.get('log.slowCallMs') ? 'info' : 'debug'
}

function writeLine (logger, { action, durationMs, verdict }) {
  const { outcome, reason, status, error } = verdict

  logger[levelFor(outcome, durationMs)](
    {
      event: {
        action,
        duration: Math.round(durationMs * NS_PER_MS),
        outcome,
        ...(reason && { reason })
      },
      ...(status && { http: { response: { status_code: status } } }),
      ...(error && { error })
    },
    `${action} ${outcome} in ${Math.round(durationMs)} ms`
  )
}

function recordMetrics (sink, { action, durationMs, verdict }) {
  const dimensions = { operation: action, outcome: verdict.outcome }

  // A sink that rejects is as harmless as one that throws.
  Promise.resolve(sink.millis('callDuration', durationMs, dimensions)).catch(
    () => {}
  )
  Promise.resolve(sink.counter('callCount', 1, dimensions)).catch(() => {})
}

function report ({
  action,
  durationMs,
  failed,
  error,
  result,
  call,
  isExpectedStatus,
  logger,
  metrics
}) {
  const verdict = judge({ failed, error, result, call, isExpectedStatus })
  const details = { action, durationMs, verdict }
  const collector = currentCollector()
  const sink = metrics ?? collector?.metrics
  const reachedOther = !NOT_REACHED.has(call.cache)

  safely(() =>
    collector?.record({
      action,
      durationMs,
      outcome: verdict.outcome,
      cache: call.cache
    })
  )
  safely(() => {
    if (reachedOther && sink) {
      recordMetrics(sink, details)
    }
  })
  safely(() =>
    writeLine(logger ?? collector?.logger ?? createLogger(), details)
  )
}

/**
 * Times one call to another system, or one named stage, and says how it went:
 * one line when it ends (`debug` when fast, `info` when slow, `warn` when it
 * failed), a duration and a count metric, and a place in the scope's summary.
 * The call's result, or its error, comes back unchanged whatever the
 * telemetry does. The contract is design G `#portal-telemetry`.
 *
 * Inside a handled message the scope (`runInScope`) says which logger and
 * metrics client to use; a call outside one passes `options`, or its line goes
 * to the service logger and no metric is recorded.
 *
 * @template T
 * @param {string} system a system from the contract, such as `github`
 * @param {string} operation a fixed name from code, never built from input
 * @param {(call: { cache?: 'hit' | 'miss' | 'shared' }) => T | Promise<T>} fn
 *   the call; a cache read says where it was answered from by setting
 *   `call.cache`
 * @param {object} [options]
 * @param {object} [options.logger] the logger for the line; otherwise the
 *   scope's, then the service's
 * @param {{ millis: Function, counter: Function }} [options.metrics] the
 *   metrics client; otherwise the scope's
 * @param {(status: number) => boolean} [options.isExpectedStatus] which
 *   statuses the caller treats as an answer (default: below 400)
 * @returns {Promise<T>}
 */
async function observe (system, operation, fn, options = {}) {
  const {
    isExpectedStatus = (status) => status < HTTP_ERROR_MIN,
    logger,
    metrics
  } = options
  const call = {}
  const started = performance.now()
  let result
  let error
  let failed = false

  try {
    result = await fn(call)
  } catch (caught) {
    failed = true
    error = caught
  }

  safely(() =>
    report({
      action: `${system}.${operation}`,
      durationMs: performance.now() - started,
      failed,
      error,
      result,
      call,
      isExpectedStatus,
      logger,
      metrics
    })
  )

  if (failed) {
    throw error
  }

  return result
}

export {
  observe
}
