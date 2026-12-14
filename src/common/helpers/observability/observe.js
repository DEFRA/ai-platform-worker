import { config } from '../../../config.js'
import { createLogger } from '../logging/logger.js'
import { currentCollector } from './call-collector.js'

const NS_PER_MS = 1_000_000
const HTTP_STATUS_MIN = 100
const HTTP_STATUS_MAX = 599
const HTTP_ERROR_MIN = 400
// A system and an operation, each made of lowercase words joined by dots.
const NAME = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/
const SYSTEM = /^[a-z0-9_]+$/
// Only a plain token is logged: a class name or a code, never a sentence.
const TOKEN = /^[\w.$-]{1,80}$/
// How far down an error's causes to look for a reason: the error, what wraps
// it and what that wraps. Octokit wraps a fetch failure, and fetch wraps the
// socket error.
const CAUSE_DEPTH = 3
// The only values a cache read may say it was answered from; anything else is
// a bug in the caller and is discarded, so `event.reason` is never built from
// it.
const CACHE_ANSWERS = new Set(['hit', 'miss', 'shared'])
// What a cache read answered from, which decides what the other system saw.
const NOT_REACHED = new Set(['hit', 'shared'])

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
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
function safely (telemetry) {
  try {
    telemetry()
  } catch {
    // Nothing to do: there is no better place to say a report failed.
  }
}

const isWord = (value) => typeof value === 'string' && SYSTEM.test(value)

let warnedInvalidName = false

// A name that breaks the contract must not stop the call it measures: the call
// runs and is logged under `{system}.invalid` (`unknown.invalid` when the
// system is no word either), and the first time says so without the name,
// which could be built from input.
function actionOf (system, operation, logger) {
  // Checked before the string is built: a template literal throws on a Symbol.
  if (isWord(system) && typeof operation === 'string') {
    const action = `${system}.${operation}`

    if (NAME.test(action)) {
      return action
    }
  }

  if (!warnedInvalidName) {
    warnedInvalidName = true
    safely(() =>
      (logger ?? currentCollector()?.logger ?? createLogger()).warn(
        'observe was given a system or operation that is not lowercase ' +
          'words joined by dots; the call is logged as {system}.invalid'
      )
    )
  }

  return `${isWord(system) ? system : 'unknown'}.invalid`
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
    next && typeof next === 'object' && chain.length < CAUSE_DEPTH;
    next = next.cause
  ) {
    chain.push(next)
  }

  return chain
}

// The other system's HTTP status, from the answer or the error itself and
// nowhere else: a `Response`'s or an Octokit error's `status`, or the AWS SDK's
// `$metadata.httpStatusCode`. Never an error's `statusCode` (or a Boom output),
// which is the answer this service gives, not the other system's, and never a
// cause's status: the one an error carries is the one it reports.
function statusOf (value) {
  const status = value?.status ?? value?.$metadata?.httpStatusCode

  return isHttpStatus(status) ? status : undefined
}

// Why a call failed, from the error and what it wraps: a client library often
// wraps a timeout or a dropped connection in an error that carries a made-up
// 500, and those mean no answer arrived, so they carry no status.
function reasonOf (error, status) {
  const chain = causeChain(error)
  const names = chain.map(({ name }) => name)
  const codes = chain.map(({ code }) => code)
  const timedOut =
    names.includes('TimeoutError') || codes.some((c) => TIMEOUT_CODES.has(c))

  if (timedOut) {
    return 'timeout'
  }

  if (names.includes('AbortError')) {
    return 'aborted'
  }

  if (codes.some((code) => NETWORK_CODES.has(code))) {
    return 'network'
  }

  return status === undefined ? 'error' : 'http_error'
}

function tokenOf (value) {
  const text = typeof value === 'number' ? String(value) : value

  return typeof text === 'string' && TOKEN.test(text) ? text : undefined
}

// A `DOMException`'s `code` is a legacy number (23 for a timeout) that says
// nothing next to its name, and a timeout is identified by a string code such
// as ETIMEDOUT, so a number is not taken for either.
function codeOf (value, { numeric }) {
  return typeof value === 'number' && !numeric ? undefined : value
}

// Only the kind of error ever reaches a log line, never its message, stack or
// cause, which can echo what was sent or asked for.
function loggableError (error, reason) {
  if (!error || typeof error !== 'object') {
    return undefined
  }

  const options = {
    numeric: !(error instanceof DOMException) && reason !== 'timeout'
  }
  const type = tokenOf(error.name)
  const code = tokenOf(
    codeOf(error.code, options) ?? codeOf(error.cause?.code, options)
  )

  return type || code
    ? { ...(type && { type }), ...(code && { code }) }
    : undefined
}

// Whether the call worked and why not. An answer is a success below 400, or
// when the caller says its status is expected; a status an error carries is
// only a success when the caller says so, since the default would call every
// error that has one a success.
function judge ({ failed, error, result, call, isExpectedStatus }) {
  if (failed) {
    const errorStatus = statusOf(error)

    if (errorStatus !== undefined && isExpectedStatus?.(errorStatus)) {
      return { outcome: 'success', status: errorStatus }
    }

    const reason = reasonOf(error, errorStatus)

    return {
      outcome: 'failure',
      reason,
      status: reason === 'http_error' ? errorStatus : undefined,
      error: loggableError(error, reason)
    }
  }

  const status = statusOf(result)
  const isAnswer = isExpectedStatus ?? ((code) => code < HTTP_ERROR_MIN)

  if (status !== undefined && !isAnswer(status)) {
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
  Promise.resolve(
    sink.millis('callDuration', Math.round(durationMs), dimensions)
  ).catch(() => {})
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
 *   statuses the caller treats as an answer: for a returned status the
 *   default is below 400, and a status an error carries (Octokit throws a
 *   304) is only a success when this says so; the error is still rethrown
 * @returns {Promise<T>}
 */
async function observe (system, operation, fn, options = {}) {
  const { isExpectedStatus, logger, metrics } = options
  const action = actionOf(system, operation, logger)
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

  if (!CACHE_ANSWERS.has(call.cache)) {
    delete call.cache
  }

  safely(() =>
    report({
      action,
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
