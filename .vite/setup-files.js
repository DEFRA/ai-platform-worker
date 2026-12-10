import { afterAll, beforeAll } from 'vitest'
import createFetchMock from 'vitest-fetch-mock'

const fetchMock = createFetchMock(vi)

beforeAll(async () => {
  // Shared by every test: no test may reach the real network.
  fetchMock.enableMocks()
  global.fetch = fetchMock
  vi.stubGlobal('fetchMock', fetchMock)
})

afterAll(async () => {
  fetchMock.disableMocks()
  vi.unstubAllGlobals()
})
