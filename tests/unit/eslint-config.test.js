import { ESLint } from 'eslint'

// `npm run lint` crashed on the scripts of a coverage report left by a test
// run, because the repository's own rules reached them. Loading the lint
// configuration is slow on a cold machine, so it is loaded once, with time.
const LOAD_TIMEOUT_MS = 60_000

describe('the lint configuration', () => {
  let eslint

  beforeAll(async () => {
    eslint = new ESLint()
    await eslint.isPathIgnored('src/config.js')
  }, LOAD_TIMEOUT_MS)

  test.each([
    'coverage/lcov-report/prettify.js',
    'coverage/lcov-report/sorter.js'
  ])('ignores the coverage report file %s', async (path) => {
    expect(await eslint.isPathIgnored(path)).toBe(true)
  })

  test('still lints the source', async () => {
    expect(await eslint.isPathIgnored('src/common/helpers/retry.js')).toBe(
      false
    )
  })
})
