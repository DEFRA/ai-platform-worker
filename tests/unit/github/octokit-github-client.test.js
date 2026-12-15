import { Octokit } from 'octokit'

import {
  createCollector,
  runInScope
} from '../../../src/common/helpers/observability/call-collector.js'
import {
  CommitLookupIncompleteError,
  RunLookupIncompleteError
} from '../../../src/github/github-client.js'
import {
  createOctokitGitHubClient
} from '../../../src/github/octokit-github-client.js'
import {
  describeGitHubClientContract
} from '../../fixtures/contracts/github-client-contract.js'
import { createFakeGitHub } from '../../fixtures/fakes/fake-github-http.js'
import { createFakeLogger } from '../../fixtures/fakes/fake-logger.js'
import { createFakeMetrics } from '../../fixtures/fakes/fake-metrics.js'

const API = 'https://api.github.com'
const NO_WAIT = { sleep: async () => {}, random: () => 0 }

function restRun (run) {
  return {
    id: run.id,
    name: run.name,
    display_title: run.name,
    status: run.status,
    conclusion: run.conclusion,
    event: run.event,
    head_sha: run.headSha,
    run_attempt: run.runAttempt,
    created_at: run.createdAt,
    updated_at: run.updatedAt,
    html_url: run.htmlUrl
  }
}

// api.github.com as the contract's harness sees it: seeded with what GitHub
// would hold, and recording what was dispatched.
function createHarness () {
  const state = {
    runs: new Map(),
    commits: new Map(),
    reports: new Map(),
    ancestry: new Set(),
    jobs: new Map(),
    dispatches: []
  }
  let nextRunId = 7001
  const { fetch, requests } = createFakeGitHub({
    'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches': ({
      params,
      body
    }) => {
      const runId = nextRunId
      nextRunId += 1

      state.dispatches.push({
        repository: `${params.owner}/${params.repo}`,
        workflowId: params.workflow_id,
        inputs: body.inputs
      })

      return {
        body: {
          workflow_run_id: runId,
          run_url:
            `${API}/repos/${params.owner}/${params.repo}` +
            `/actions/runs/${runId}`,
          html_url: `https://github.com/${params.owner}/${params.repo}/actions/runs/${runId}`
        }
      }
    },
    'GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs': ({
      params,
      query
    }) => {
      const from = Date.parse(query.get('created').replace('>=', ''))
      const runs = (
        state.runs.get(
          `${params.owner}/${params.repo}:${params.workflow_id}`
        ) ?? []
      ).filter((run) => Date.parse(run.createdAt) >= from)

      return {
        body: {
          workflow_runs: query.get('page') === '1' ? runs.map(restRun) : []
        }
      }
    },
    'GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts': ({
      params
    }) => {
      const key = `${params.owner}/${params.repo}:${params.run_id}`
      const found = [...state.reports.keys()].filter((candidate) =>
        candidate.startsWith(key)
      )

      return {
        body: {
          artifacts: found.map((candidate) => ({
            name: `run-report-${candidate.split(':').at(-1)}.json`,
            expired: state.reports.get(candidate) === null,
            archive_download_url:
              `${API}/repos/${params.owner}/${params.repo}` +
              `/actions/artifacts/${params.run_id}/zip`
          }))
        }
      }
    },
    'GET /repos/{owner}/{repo}/actions/artifacts/{id}/zip': ({ params }) => {
      const key = `${params.owner}/${params.repo}:${params.id}`
      const [found] = [...state.reports.entries()].filter(([candidate]) =>
        candidate.startsWith(key)
      )

      return { body: found?.[1] }
    },
    'GET /repos/{owner}/{repo}/commits': ({ params, query }) => {
      const since = Date.parse(query.get('since'))
      const page = Number(query.get('page') ?? 1)
      const perPage = Number(query.get('per_page') ?? 30)

      return {
        body: (state.commits.get(`${params.owner}/${params.repo}`) ?? [])
          .filter(
            (commit) =>
              commit.path === query.get('path') &&
              Date.parse(commit.committedAt) >= since
          )
          .toSorted(
            (a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt)
          )
          .slice((page - 1) * perPage, page * perPage)
          .map((commit) => ({
            sha: commit.sha,
            commit: {
              message: commit.message,
              committer: { date: commit.committedAt }
            }
          }))
      }
    },
    'GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs': ({ params }) => ({
      body: {
        jobs: (
          state.jobs.get(`${params.owner}/${params.repo}:${params.run_id}`) ??
          []
        ).map((name) => ({ name }))
      }
    }),
    'GET /repos/{owner}/{repo}/compare/{basehead}': ({ params }) => {
      const [ancestor, descendant] = params.basehead.split('...')
      const repository = `${params.owner}/${params.repo}`

      if (ancestor === descendant) {
        return { body: { status: 'identical' } }
      }

      return {
        body: {
          status: state.ancestry.has(`${repository}:${ancestor}:${descendant}`)
            ? 'ahead'
            : 'diverged'
        }
      }
    }
  })
  const octokit = new Octokit({
    request: { fetch, retries: 0 },
    throttle: { enabled: false }
  })
  const client = createOctokitGitHubClient({
    clientFor: () => octokit,
    retryOptions: NO_WAIT
  })

  return {
    client,
    requests,
    state,
    seedRuns: (repository, workflowId, runs) =>
      state.runs.set(`${repository}:${workflowId}`, runs),
    seedCommits: (repository, commits) =>
      state.commits.set(repository, commits),
    seedReport: (repository, runId, environment, report) =>
      state.reports.set(`${repository}:${runId}:${environment}`, report),
    seedAncestor: (repository, ancestor, descendant) =>
      state.ancestry.add(`${repository}:${ancestor}:${descendant}`),
    seedJobs: (repository, runId, names) =>
      state.jobs.set(`${repository}:${runId}`, names),
    dispatches: () => state.dispatches
  }
}

describeGitHubClientContract('Octokit adapter', createHarness)

function clientOver (routes, retryOptions = NO_WAIT) {
  const { fetch, requests } = createFakeGitHub(routes)
  const octokit = new Octokit({
    request: { fetch, retries: 0 },
    throttle: { enabled: false }
  })

  return {
    client: createOctokitGitHubClient({
      clientFor: () => octokit,
      retryOptions
    }),
    requests
  }
}

const RUNS_ROUTE =
  'GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs'
const PARAMS = {
  repository: 'DEFRA/ai-platform-tenants',
  workflowId: 'submit.yml',
  createdFrom: '2026-10-26T12:00:00Z'
}

describe('the Octokit GitHub client', () => {
  test('dispatches on main and asks GitHub for the run details', async () => {
    const { client, requests } = clientOver({
      'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches':
        () => ({
          body: {
            workflow_run_id: 5,
            html_url: 'https://github.com/o/r/actions/runs/5'
          }
        })
    })
    const signal = new AbortController().signal

    await client.dispatchWorkflow({
      repository: 'DEFRA/ai-platform-tenants',
      workflowId: 'apply.yml',
      inputs: { environment: 'infradev' },
      signal
    })

    expect(requests[0].path).toBe(
      '/repos/DEFRA/ai-platform-tenants/actions/workflows/apply.yml/dispatches'
    )
    expect(requests[0].body).toEqual({
      ref: 'main',
      inputs: { environment: 'infradev' },
      return_run_details: true
    })
    expect(requests[0].signal).toBeDefined()
  })

  test('returns no run when GitHub answers 204 without details', async () => {
    const { client } = clientOver({
      'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches':
        () => ({ status: 204 })
    })

    await expect(
      client.dispatchWorkflow({ ...PARAMS, inputs: {} })
    ).resolves.toEqual({ runId: null, runUrl: null })
  })

  test(
    'never retries a dispatch, so a lost response ' +
      'cannot start a second run',
    async () => {
      let calls = 0
      const { client } = clientOver({
        'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches':
          () => {
            calls += 1

            return { status: 502, body: { message: 'Bad Gateway' } }
          }
      })

      await expect(
        client.dispatchWorkflow({ ...PARAMS, inputs: {} })
      ).rejects.toMatchObject({ status: 502 })
      expect(calls).toBe(1)
    }
  )

  test(
    'retries a read that fails with a server error, then succeeds',
    async () => {
      let calls = 0
      const { client } = clientOver({
        [RUNS_ROUTE]: () => {
          calls += 1

          return calls === 1
            ? { status: 502, body: { message: 'Bad Gateway' } }
            : { body: { workflow_runs: [] } }
        }
      })

      await expect(client.listWorkflowRuns(PARAMS)).resolves.toEqual([])
      expect(calls).toBe(2)
    }
  )

  test('does not retry a read GitHub refuses', async () => {
    let calls = 0
    const { client } = clientOver({
      [RUNS_ROUTE]: () => {
        calls += 1

        return { status: 403, body: { message: 'rate limited' } }
      }
    })

    await expect(client.listWorkflowRuns(PARAMS)).rejects.toMatchObject({
      status: 403
    })
    expect(calls).toBe(1)
  })

  describe('the run lookup is bounded and fails closed', () => {
    const PAGE = 100
    const MAX_PAGES = 3

    function restRuns (count) {
      return Array.from({ length: count }, (_, index) => ({
        id: index + 1,
        name: 'submit',
        status: 'completed',
        conclusion: 'success',
        event: 'workflow_dispatch',
        head_sha: 'a'.repeat(40),
        created_at: '2026-10-26T12:00:00Z',
        html_url: 'https://github.com/o/r/actions/runs/1'
      }))
    }

    function clientWithPages (lengths) {
      const pages = []
      const { client } = clientOver({
        [RUNS_ROUTE]: ({ query }) => {
          pages.push(query.get('page'))

          return {
            body: {
              workflow_runs: restRuns(lengths[Number(query.get('page')) - 1])
            }
          }
        }
      })

      return { client, pages }
    }

    test(
      'reads the pages until one is short, and returns every run',
      async () => {
        const { client, pages } = clientWithPages([PAGE, PAGE, 99])

        const runs = await client.listWorkflowRuns(PARAMS)

        expect(pages).toEqual(['1', '2', '3'])
        expect(runs).toHaveLength(299)
        expect(runs[0].runAttempt).toBe(1)
      }
    )

    test(
      'refuses to answer when the run search hits the page budget',
      async () => {
        const { client, pages } = clientWithPages([PAGE, PAGE, PAGE, PAGE])

        await expect(client.listWorkflowRuns(PARAMS)).rejects.toBeInstanceOf(
          RunLookupIncompleteError
        )
        expect(pages).toEqual(['1', '2', '3'])
        expect(pages).toHaveLength(MAX_PAGES)
      }
    )

    test(
      'names the repository and workflow it could not search to the end',
      async () => {
        const { client } = clientWithPages([PAGE, PAGE, PAGE])

        await expect(client.listWorkflowRuns(PARAMS)).rejects.toThrow(
          /submit\.yml.*DEFRA\/ai-platform-tenants/
        )
      }
    )
  })

  describe('the commit lookup is paged, bounded and fails closed', () => {
    const PAGE = 100
    const MAX_PAGES = 3
    const COMMITS_ROUTE = 'GET /repos/{owner}/{repo}/commits'
    const COMMIT_PARAMS = {
      repository: 'DEFRA/ai-platform-tenants',
      path: 'environments/infradev/alpha.json',
      since: '2026-10-26T12:00:00Z'
    }

    function restCommits (count, message = 'chore: another change') {
      return Array.from({ length: count }, (_, index) => ({
        sha: String(index + 1).padStart(40, '0'),
        commit: {
          message,
          committer: { date: '2026-10-26T12:05:00Z' }
        }
      }))
    }

    function clientWithPages (pagesOfCommits) {
      const pages = []
      const { client } = clientOver({
        [COMMITS_ROUTE]: ({ query }) => {
          const page = Number(query.get('page'))

          pages.push(page)

          return { body: pagesOfCommits[page - 1] ?? [] }
        }
      })

      return { client, pages }
    }

    test(
      'finds the operation commit that lies behind a ' +
        'full first page of newer changes',
      async () => {
        const older = restCommits(1, 'feat: write\n\nOperation-Id: op-7f3c9a1e')
        const { client, pages } = clientWithPages([restCommits(PAGE), older])

        const commits = await client.listCommits(COMMIT_PARAMS)

        expect(pages).toEqual([1, 2])
        expect(commits).toHaveLength(PAGE + 1)
        expect(commits.at(-1).message).toContain('Operation-Id: op-7f3c9a1e')
      }
    )

    test(
      'refuses to answer when the commit search hits the page budget',
      async () => {
        const { client, pages } = clientWithPages(
          Array.from({ length: MAX_PAGES + 1 }, () => restCommits(PAGE))
        )

        await expect(client.listCommits(COMMIT_PARAMS)).rejects.toBeInstanceOf(
          CommitLookupIncompleteError
        )
        expect(pages).toEqual([1, 2, 3])
        expect(pages).toHaveLength(MAX_PAGES)
      }
    )

    test(
      'names the repository and path it could not search to the end',
      async () => {
        const { client } = clientWithPages(
          Array.from({ length: MAX_PAGES }, () => restCommits(PAGE))
        )

        await expect(client.listCommits(COMMIT_PARAMS)).rejects.toThrow(
          /environments\/infradev\/alpha\.json.*DEFRA\/ai-platform-tenants/
        )
      }
    )
  })

  test('asks only for runs on main from the time', async () => {
    const { client, requests } = clientOver({
      [RUNS_ROUTE]: () => ({ body: { workflow_runs: [] } })
    })

    await client.listWorkflowRuns(PARAMS)

    expect(requests[0].query.get('branch')).toBe('main')
    expect(requests[0].query.get('created')).toBe('>=2026-10-26T12:00:00Z')
  })

  test(
    'reads a run report served as bytes, whatever its content type',
    async () => {
      const report = { outcome: 'success' }
      const { client } = clientOver({
        'GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts': () => ({
          body: {
            artifacts: [
              {
                name: 'run-report-infradev.json',
                expired: false,
                archive_download_url: `${API}/repos/o/r/actions/artifacts/1/zip`
              }
            ]
          }
        }),
        'GET /repos/{owner}/{repo}/actions/artifacts/{id}/zip': () => ({
          body: report,
          headers: { 'content-type': 'application/octet-stream' }
        })
      })

      await expect(
        client.getRunReport({
          repository: 'DEFRA/ai-platform-tenants',
          runId: 9,
          runAttempt: 1,
          environment: 'infradev'
        })
      ).resolves.toEqual(report)
    }
  )

  test('reads a run report served as text', async () => {
    const { client } = clientOver({
      'GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts': () => ({
        body: {
          artifacts: [
            {
              name: 'run-report-infradev.json',
              expired: false,
              archive_download_url: `${API}/repos/o/r/actions/artifacts/1/zip`
            }
          ]
        }
      }),
      'GET /repos/{owner}/{repo}/actions/artifacts/{id}/zip': () => ({
        body: JSON.stringify({ outcome: 'failure' }),
        headers: { 'content-type': 'text/plain' }
      })
    })

    await expect(
      client.getRunReport({
        repository: 'DEFRA/ai-platform-tenants',
        runId: 9,
        runAttempt: 1,
        environment: 'infradev'
      })
    ).resolves.toEqual({ outcome: 'failure' })
  })

  test('reads no report for a run GitHub no longer has', async () => {
    const { client } = clientOver({})

    await expect(
      client.getRunReport({
        repository: 'DEFRA/ai-platform-tenants',
        runId: 9,
        runAttempt: 1,
        environment: 'infradev'
      })
    ).resolves.toBeNull()
  })

  test('lets any other error from a report read through', async () => {
    const { client } = clientOver({
      'GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts': () => ({
        status: 403,
        body: { message: 'forbidden' }
      })
    })

    await expect(
      client.getRunReport({
        repository: 'DEFRA/ai-platform-tenants',
        runId: 9,
        runAttempt: 1,
        environment: 'infradev'
      })
    ).rejects.toMatchObject({ status: 403 })
  })

  test(
    'is not an ancestor for an unknown commit, and surfaces other errors',
    async () => {
      const { client } = clientOver({})
      const params = {
        repository: 'DEFRA/ai-platform-tenants',
        ancestor: 'a'.repeat(40),
        descendant: 'b'.repeat(40)
      }

      await expect(client.isAncestor(params)).resolves.toBe(false)

      const failing = clientOver({
        'GET /repos/{owner}/{repo}/compare/{basehead}': () => ({
          status: 403,
          body: { message: 'forbidden' }
        })
      })

      await expect(failing.client.isAncestor(params)).rejects.toMatchObject({
        status: 403
      })
    }
  )

  describe('timing its reads for the command summary and the metrics', () => {
    const REPOSITORY = 'DEFRA/ai-platform-tenants'
    const ARTIFACTS_ROUTE =
      'GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts'
    const COMPARE_ROUTE = 'GET /repos/{owner}/{repo}/compare/{basehead}'
    const reportArtifact = {
      name: 'run-report-infradev.json',
      expired: false,
      archive_download_url: `${API}/repos/o/r/actions/artifacts/1/zip`
    }

    // Reads inside the scope of a handled command, as the worker runs them.
    function scoped (routes, retryOptions = NO_WAIT) {
      const { client } = clientOver(routes, retryOptions)
      const logger = createFakeLogger()
      const metrics = createFakeMetrics()
      const collector = createCollector({ logger, metrics })

      return {
        logger,
        metrics,
        collector,
        run: (fn) => runInScope(collector, () => fn(client))
      }
    }

    const operations = ({ metrics }) =>
      metrics.counter.mock.calls.map(([, , { operation, outcome }]) => [
        operation,
        outcome
      ])

    test('counts a read that is retried as one call', async () => {
      let calls = 0
      const { run, logger, metrics } = scoped({
        [RUNS_ROUTE]: () => {
          calls += 1

          return calls === 1
            ? { status: 502, body: { message: 'Bad Gateway' } }
            : { body: { workflow_runs: [] } }
        }
      })

      await run((client) => client.listWorkflowRuns(PARAMS))

      expect(calls).toBe(2)
      expect(operations({ metrics })).toEqual([['github.runs.list', 'success']])
      expect(logger.debug).toHaveBeenCalledTimes(1)
      expect(logger.debug.mock.calls[0][0]).toMatchObject({
        event: { action: 'github.runs.list', outcome: 'success' },
        http: { response: { status_code: 200 } }
      })
    })

    test('counts each page of a paged read as a call', async () => {
      const full = Array.from({ length: 100 }, (_, id) => ({
        id: id + 1,
        name: 'submit',
        status: 'completed',
        created_at: '2026-10-26T12:00:00Z'
      }))
      const { run, metrics } = scoped({
        [RUNS_ROUTE]: ({ query }) => ({
          body: {
            workflow_runs: query.get('page') === '1' ? full : []
          }
        })
      })

      await run((client) => client.listWorkflowRuns(PARAMS))

      expect(operations({ metrics })).toEqual([
        ['github.runs.list', 'success'],
        ['github.runs.list', 'success']
      ])
    })

    test.each([
      [
        'lists commits',
        'GET /repos/{owner}/{repo}/commits',
        { body: [] },
        (client) =>
          client.listCommits({
            repository: REPOSITORY,
            path: 'environments/infradev/alpha.json',
            since: '2026-10-26T12:00:00Z'
          }),
        'github.commits.list'
      ],
      [
        'lists the jobs of a run',
        'GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs',
        { body: { jobs: [] } },
        (client) =>
          client.listRunJobNames({ repository: REPOSITORY, runId: 9 }),
        'github.jobs.list'
      ],
      [
        'compares two commits',
        COMPARE_ROUTE,
        { body: { status: 'ahead' } },
        (client) =>
          client.isAncestor({
            repository: REPOSITORY,
            ancestor: 'a'.repeat(40),
            descendant: 'b'.repeat(40)
          }),
        'github.compare'
      ]
    ])('names the call that %s', async (_name, route, answer, read, action) => {
      const { run, metrics } = scoped({ [route]: () => answer })

      await run(read)

      expect(operations({ metrics })).toEqual([[action, 'success']])
    })

    test('times the report lookup and its download apart', async () => {
      const { run, metrics } = scoped({
        [ARTIFACTS_ROUTE]: () => ({ body: { artifacts: [reportArtifact] } }),
        'GET /repos/{owner}/{repo}/actions/artifacts/{id}/zip': () => ({
          body: { outcome: 'success' }
        })
      })

      await run((client) =>
        client.getRunReport({
          repository: REPOSITORY,
          runId: 9,
          runAttempt: 1,
          environment: 'infradev'
        })
      )

      expect(operations({ metrics })).toEqual([
        ['github.artifacts.list', 'success'],
        ['github.artifacts.download', 'success']
      ])
    })

    test('counts a missing report, a 404, as an answer', async () => {
      const { run, logger, metrics } = scoped({})

      await expect(
        run((client) =>
          client.getRunReport({
            repository: REPOSITORY,
            runId: 9,
            runAttempt: 1,
            environment: 'infradev'
          })
        )
      ).resolves.toBeNull()

      expect(operations({ metrics })).toEqual([
        ['github.artifacts.list', 'success']
      ])
      expect(logger.warn).not.toHaveBeenCalled()
      expect(logger.debug.mock.calls[0][0].http).toEqual({
        response: { status_code: 404 }
      })
    })

    test('counts a commit that GitHub does not know as an answer', async () => {
      const { run, logger, metrics } = scoped({})

      await expect(
        run((client) =>
          client.isAncestor({
            repository: REPOSITORY,
            ancestor: 'a'.repeat(40),
            descendant: 'b'.repeat(40)
          })
        )
      ).resolves.toBe(false)

      expect(operations({ metrics })).toEqual([['github.compare', 'success']])
      expect(logger.warn).not.toHaveBeenCalled()
    })

    test('records an unexpected 404 as a failure, not an answer', async () => {
      const { run, logger, metrics } = scoped({
        [RUNS_ROUTE]: () => ({ status: 404, body: { message: 'Not Found' } })
      })

      await expect(
        run((client) => client.listWorkflowRuns(PARAMS))
      ).rejects.toMatchObject({ status: 404 })

      expect(operations({ metrics })).toEqual([['github.runs.list', 'failure']])
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn.mock.calls[0][0]).toMatchObject({
        event: { action: 'github.runs.list', outcome: 'failure' },
        http: { response: { status_code: 404 } }
      })
    })

    test('warns, rethrows and records a failure on a refusal', async () => {
      const { run, logger, metrics } = scoped({
        [RUNS_ROUTE]: () => ({ status: 403, body: { message: 'rate limited' } })
      })

      await expect(
        run((client) => client.listWorkflowRuns(PARAMS))
      ).rejects.toMatchObject({ status: 403 })

      expect(operations({ metrics })).toEqual([['github.runs.list', 'failure']])
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn.mock.calls[0][0]).toEqual({
        event: {
          action: 'github.runs.list',
          duration: expect.any(Number),
          outcome: 'failure',
          reason: 'http_error'
        },
        http: { response: { status_code: 403 } },
        error: { type: 'HttpError' }
      })
    })

    test('reads a timeout through the error Octokit wraps it in', async () => {
      const octokit = new Octokit({
        request: {
          fetch: async () => {
            throw new DOMException('The operation timed out', 'TimeoutError')
          },
          retries: 0
        },
        throttle: { enabled: false }
      })
      const client = createOctokitGitHubClient({
        clientFor: () => octokit,
        retryOptions: NO_WAIT
      })
      const logger = createFakeLogger()
      const metrics = createFakeMetrics()

      await expect(
        runInScope(createCollector({ logger, metrics }), () =>
          client.listWorkflowRuns(PARAMS)
        )
      ).rejects.toMatchObject({ status: 500 })

      const [line] = logger.warn.mock.calls[0]
      expect(line.event.reason).toBe('timeout')
      expect(line.http).toBeUndefined()
      expect(metrics.counter).toHaveBeenCalledWith('callCount', 1, {
        operation: 'github.runs.list',
        outcome: 'failure'
      })
    })

    test('leaves the dispatch to the dispatcher, which times it', async () => {
      const { run, logger, metrics } = scoped({
        'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches':
          () => ({ status: 204 })
      })

      await run((client) => client.dispatchWorkflow({ ...PARAMS, inputs: {} }))

      expect(metrics.counter).not.toHaveBeenCalled()
      expect(logger.debug).not.toHaveBeenCalled()
    })

    test('names no repository, path or workflow in its lines', async () => {
      const { run, logger } = scoped({
        [RUNS_ROUTE]: () => ({ status: 403, body: { message: 'secret' } }),
        'GET /repos/{owner}/{repo}/commits': () => ({ body: [] })
      })

      await run((client) => client.listWorkflowRuns(PARAMS)).catch(() => {})
      await run((client) =>
        client.listCommits({
          repository: REPOSITORY,
          path: 'environments/infradev/alpha.json',
          since: '2026-10-26T12:00:00Z'
        })
      )

      const logged = JSON.stringify([
        ...logger.debug.mock.calls,
        ...logger.warn.mock.calls
      ])
      expect(logged).not.toMatch(/ai-platform-tenants|alpha|submit|secret/)
    })
  })
})
