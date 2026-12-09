const exitOnUnhandledRejection = vi.fn()
const startServer = vi.fn()

vi.mock('../../src/common/helpers/exit-on-unhandled-rejection.js', () => ({
  exitOnUnhandledRejection
}))
vi.mock('../../src/common/helpers/start-server.js', () => ({ startServer }))

describe('starting the worker', () => {
  test('exits on an unhandled rejection and starts the server', async () => {
    await import('../../src/index.js')

    expect(exitOnUnhandledRejection).toHaveBeenCalledTimes(1)
    expect(startServer).toHaveBeenCalledTimes(1)
    expect(exitOnUnhandledRejection.mock.invocationCallOrder[0]).toBeLessThan(
      startServer.mock.invocationCallOrder[0]
    )
  })
})
