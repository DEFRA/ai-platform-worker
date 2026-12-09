import hapi from '@hapi/hapi'

describe('starting the server', () => {
  let createServerSpy
  let hapiServerSpy
  let startServerImport
  let createServerImport

  // The worker plugin is replaced: a real one needs queues and App credentials.
  const worker = {
    plugin: {
      name: 'gitops-worker',
      register (server) {
        server.decorate('server', 'gitopsConsumer', { isRunning: true })
      }
    }
  }

  beforeAll(async () => {
    vi.stubEnv('PORT', '3098')
    createServerImport = await import('../../../../src/server.js')
    startServerImport =
      await import('../../../../src/common/helpers/start-server.js')

    createServerSpy = vi.spyOn(createServerImport, 'createServer')
    hapiServerSpy = vi.spyOn(hapi, 'server')
  })

  afterAll(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  describe('when the server starts', () => {
    test(
      'creates the server and starts it with the given plugins',
      async () => {
        const server = await startServerImport.startServer({ worker })

        expect(createServerSpy).toHaveBeenCalledWith({ worker })
        expect(hapiServerSpy).toHaveBeenCalled()

        await server.stop()
      }
    )
  })

  describe('when the server fails to start', () => {
    test('rejects with the startup error', async () => {
      createServerSpy.mockRejectedValue(new Error('Server failed to start'))

      await expect(startServerImport.startServer()).rejects.toThrow(
        'Server failed to start'
      )
    })
  })
})
