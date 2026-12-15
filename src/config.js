import convict from 'convict'
import convictFormatWithValidator from 'convict-format-with-validator'

import { githubConfigSchema } from './config-github.js'
import { gitopsConfigSchema, handlerTimeoutFormat } from './config-gitops.js'

convict.addFormats(convictFormatWithValidator)
convict.addFormat(handlerTimeoutFormat)
convict.addFormat({
  name: 'repository',
  validate (value) {
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value)) {
      throw new Error('must be a repository as owner/name')
    }
  }
})

const isProduction = process.env.NODE_ENV === 'production'
const isTest = process.env.NODE_ENV === 'test'

// Whatever a log line names, these are removed: a team file document, the
// person who asked, and every kind of token or key.
const sensitiveLogPaths = [
  'document',
  '*.document',
  'requestedBy',
  '*.requestedBy',
  'token',
  '*.token',
  'privateKey',
  '*.privateKey'
]

const config = convict({
  serviceVersion: {
    doc:
      'The service version, this variable is injected ' +
      'into your docker container in CDP environments',
    format: String,
    nullable: true,
    default: null,
    env: 'SERVICE_VERSION'
  },
  host: {
    doc: 'The IP address to bind',
    format: 'ipaddress',
    default: '0.0.0.0',
    env: 'HOST'
  },
  port: {
    doc: 'The port to bind',
    format: 'port',
    default: 3001,
    env: 'PORT'
  },
  serviceName: {
    doc: 'Api Service Name',
    format: String,
    default: 'ai-platform-worker'
  },
  cdpEnvironment: {
    doc:
      'The CDP environment the app is running in. With ' +
      'the addition of "local" for local development',
    format: [
      'local',
      'infra-dev',
      'management',
      'dev',
      'test',
      'perf-test',
      'ext-test',
      'prod'
    ],
    default: 'local',
    env: 'ENVIRONMENT'
  },
  log: {
    isEnabled: {
      doc: 'Is logging enabled',
      format: Boolean,
      default: !isTest,
      env: 'LOG_ENABLED'
    },
    level: {
      doc: 'Logging level',
      format: ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'],
      default: 'info',
      env: 'LOG_LEVEL'
    },
    format: {
      doc: 'Format to output logs in',
      format: ['ecs', 'pino-pretty'],
      default: isProduction ? 'ecs' : 'pino-pretty',
      env: 'LOG_FORMAT'
    },
    redact: {
      doc:
        'Log paths to redact: never a document, a ' +
        'requester or a token (plan 7)',
      format: Array,
      default: [
        ...(isProduction
          ? ['req.headers.authorization', 'req.headers.cookie', 'res.headers']
          : ['req', 'res', 'responseTime']),
        ...sensitiveLogPaths
      ]
    },
    slowCallMs: {
      doc:
        'A call to another system that takes this long or longer is logged ' +
        'at info, a faster one at debug; 0 logs every call at info',
      format: 'nat',
      default: 1000,
      env: 'LOG_SLOW_CALL_MS'
    }
  },
  gitops: gitopsConfigSchema,
  github: githubConfigSchema,
  httpProxy: {
    doc: 'HTTP Proxy URL',
    format: String,
    nullable: true,
    default: null,
    env: 'HTTP_PROXY'
  },
  tracing: {
    header: {
      doc: 'CDP tracing header name',
      format: String,
      default: 'x-cdp-request-id',
      env: 'TRACING_HEADER'
    }
  }
})

config.validate({ allowed: 'strict' })

export {
  config
}
