import { EventEmitter } from 'node:events'

import {
  exitOnUnhandledRejection
} from '../../../../src/common/helpers/exit-on-unhandled-rejection.js'
import { createFakeLogger } from '../../../fixtures/fakes/fake-logger.js'

describe('exiting on an unhandled rejection', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('logs the failure and exits non-zero on an unhandled rejection', () => {
    const target = new EventEmitter()
    const logger = { ...createFakeLogger(), fatal: vi.fn() }
    const exit = vi.fn()

    exitOnUnhandledRejection({ logger, exit, target })
    target.emit('unhandledRejection', new Error('boom'))

    expect(logger.fatal).toHaveBeenCalledWith(
      { message: 'boom' },
      'Unhandled rejection, exiting'
    )
    expect(exit).toHaveBeenCalledWith(1)
  })

  test('copes with a rejection that is not an error', () => {
    const target = new EventEmitter()
    const logger = { fatal: vi.fn() }
    const exit = vi.fn()

    exitOnUnhandledRejection({ logger, exit, target })
    target.emit('unhandledRejection', undefined)

    expect(logger.fatal).toHaveBeenCalledWith(
      { message: undefined },
      expect.any(String)
    )
    expect(exit).toHaveBeenCalledWith(1)
  })

  test('exits the process with code 1 by default', () => {
    const target = new EventEmitter()
    const logger = { fatal: vi.fn() }
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined)

    exitOnUnhandledRejection({ logger, target })
    target.emit('unhandledRejection', new Error('boom'))

    expect(exit).toHaveBeenCalledWith(1)
  })

  test('listens for unhandled rejections on the process by default', () => {
    const on = vi.spyOn(process, 'on').mockImplementation(() => process)

    exitOnUnhandledRejection()

    expect(on).toHaveBeenCalledWith('unhandledRejection', expect.any(Function))
  })
})
