/**
 * The download chain and the batched update.
 *
 * A GitHub source is fetched by trying, in order: a sparse checkout, the same
 * checkout once more, a plain shallow clone, and finally the provider tarball.
 * These tests pin the two things that used to be invisible: which stage produced
 * the tree, and what the failure chain looks like when every stage fails. All of
 * them run against `file://` fixtures, so no network is involved.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0
const gitTest = hasGit ? test : test.skip

import {
  configureLibrary,
  downloadRepo,
  fullCloneRepo,
  groupGitSources,
  installSourceFromTree,
  sparseCloneRepo,
} from '../src/library.js'

/** Every file below `dir`, as slash-separated paths relative to it. */
async function listFiles(dir, prefix = '') {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      out.push(...(await listFiles(join(dir, entry.name), relative)))
      continue
    }
    out.push(relative)
  }
  return out.sort()
}

/** A repository with two skills plus a payload a sparse fetch never touches. */
async function makeFixtureRepo(t) {
  const root = await mkdtemp(join(tmpdir(), 'rp-chain-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const work = join(root, 'work')
  await mkdir(join(work, 'skills/alpha'), { recursive: true })
  await mkdir(join(work, 'skills/beta'), { recursive: true })
  await mkdir(join(work, 'docs'), { recursive: true })
  await writeFile(join(work, 'skills/alpha/SKILL.md'), '---\nname: alpha\ndescription: first skill\n---\nbody\n')
  await writeFile(join(work, 'skills/beta/SKILL.md'), '---\nname: beta\ndescription: second skill\n---\nbody\n')
  await writeFile(join(work, 'docs/huge.txt'), 'x'.repeat(256 * 1024))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: work })
  execFileSync('git', ['add', '-A'], { cwd: work })
  execFileSync('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=test', 'commit', '-qm', 'init'], { cwd: work })
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work }).toString().trim()
  const origin = join(root, 'host')
  await mkdir(join(origin, 'owner'), { recursive: true })
  const bare = join(origin, 'owner/repo.git')
  execFileSync('git', ['clone', '-q', '--bare', work, bare])
  return { work, root, origin, sha, bare, project: 'owner/repo' }
}

/** The parsed-repository shape `parseRepoUrl` produces for a GitHub project. */
function githubRepo(fixture, origin = `file://${fixture.origin}`) {
  return {
    provider: 'github',
    host: 'github.com',
    hostLabel: 'github.com',
    origin,
    apiBase: 'https://api.github.com',
    project: fixture.project,
    branchHint: '',
    subdirHint: '',
  }
}

/** A source record shaped like the ones the store keeps. */
function sourceRecord(fixture, id, subdir, overrides = {}) {
  return {
    id,
    kind: 'git',
    label: `${fixture.project}@main`,
    url: `https://github.com/${fixture.project}`,
    provider: 'github',
    host: 'github.com',
    project: fixture.project,
    branch: 'main',
    subdir,
    sha: fixture.sha,
    skills: [],
    excluded: [],
    createdAt: '2026-11-20T00:00:00.000Z',
    ...overrides,
  }
}

gitTest('several sub-directories of one repository come from a single clone', async (t) => {
  const fixture = await makeFixtureRepo(t)
  const workDir = await mkdtemp(join(tmpdir(), 'rp-chain-work-'))
  t.after(() => rm(workDir, { recursive: true, force: true }))

  const result = await sparseCloneRepo({
    repo: githubRepo(fixture),
    branch: 'main',
    subdirs: ['skills/alpha', 'skills/beta'],
    workDir,
  })

  assert.equal(result.sha, fixture.sha)
  assert.deepEqual(await listFiles(result.extractDir), [
    'repo/skills/alpha/SKILL.md',
    'repo/skills/beta/SKILL.md',
  ], 'the payload outside the requested directories must not be checked out')
})

gitTest('the full clone fallback materialises the whole tree', async (t) => {
  const fixture = await makeFixtureRepo(t)
  const workDir = await mkdtemp(join(tmpdir(), 'rp-chain-work-'))
  t.after(() => rm(workDir, { recursive: true, force: true }))

  const result = await fullCloneRepo({ repo: githubRepo(fixture), branch: 'main', workDir })

  assert.equal(result.sha, fixture.sha)
  assert.deepEqual(await listFiles(result.extractDir), [
    'repo/docs/huge.txt',
    'repo/skills/alpha/SKILL.md',
    'repo/skills/beta/SKILL.md',
  ])
})

gitTest('a total failure reports every stage of the chain, not just the last timeout', async (t) => {
  const fixture = await makeFixtureRepo(t)
  configureLibrary({ retryDelayMs: 0 })
  t.after(() => configureLibrary({ retryDelayMs: 2_000 }))

  await assert.rejects(
    downloadRepo({
      repo: githubRepo(fixture, 'file:///nonexistent-repository'),
      branch: 'main',
      subdir: 'skills/alpha',
    }),
    (error) => {
      const message = error instanceof Error ? error.message : String(error)
      assert.match(message, /^下载失败：/)
      assert.match(message, /稀疏检出失败（/)
      assert.match(message, /稀疏检出（重试）失败（/)
      assert.match(message, /全量克隆失败（/)
      assert.match(message, /整包下载失败（/)
      return true
    },
  )
})

gitTest('a missing sub-directory stops the chain instead of trying another transport', async (t) => {
  const fixture = await makeFixtureRepo(t)

  await assert.rejects(
    downloadRepo({ repo: githubRepo(fixture), branch: 'main', subdir: 'skills/nope' }),
    (error) => {
      const message = error instanceof Error ? error.message : String(error)
      assert.match(message, /子目录 skills\/nope 在 main 上不存在/)
      assert.doesNotMatch(message, /全量克隆/, 'a typo must not escalate to a full clone')
      assert.doesNotMatch(message, /整包下载/, 'a typo must not download the whole tarball')
      return true
    },
  )
})

gitTest('a tolerant download reports the missing directory instead of failing', async (t) => {
  const fixture = await makeFixtureRepo(t)

  const result = await downloadRepo({
    repo: githubRepo(fixture),
    branch: 'main',
    subdirs: ['skills/alpha', 'skills/nope'],
    tolerantSubdirs: true,
  })
  t.after(() => rm(result.workDir, { recursive: true, force: true }))

  assert.deepEqual(result.missing, ['skills/nope'])
  assert.deepEqual(await listFiles(result.extractDir), ['repo/skills/alpha/SKILL.md'])
})

gitTest('installSourceFromTree installs the named sub-directory only', async (t) => {
  const fixture = await makeFixtureRepo(t)
  const extractDir = await mkdtemp(join(tmpdir(), 'rp-chain-tree-'))
  const root = await mkdtemp(join(tmpdir(), 'rp-chain-library-'))
  t.after(() => rm(extractDir, { recursive: true, force: true }))
  t.after(() => rm(root, { recursive: true, force: true }))
  execFileSync('git', ['clone', '-q', fixture.bare, join(extractDir, 'repo')])

  const result = await installSourceFromTree({
    source: sourceRecord(fixture, 'src_a', 'skills/beta'),
    extractDir,
    sha: fixture.sha,
    digest: 'sha256:fixture',
    root,
  })

  assert.equal(result.changed, true)
  assert.deepEqual(result.installed, ['beta'])
  assert.deepEqual(await readdir(join(root, 'beta')), ['SKILL.md'])
})

gitTest('a missing sub-directory is named instead of surfacing a bare ENOENT', async (t) => {
  const fixture = await makeFixtureRepo(t)
  const extractDir = await mkdtemp(join(tmpdir(), 'rp-chain-tree-'))
  const root = await mkdtemp(join(tmpdir(), 'rp-chain-library-'))
  t.after(() => rm(extractDir, { recursive: true, force: true }))
  t.after(() => rm(root, { recursive: true, force: true }))
  execFileSync('git', ['clone', '-q', fixture.bare, join(extractDir, 'repo')])

  await assert.rejects(
    installSourceFromTree({
      source: sourceRecord(fixture, 'src_a', 'skills/nope'),
      extractDir,
      sha: fixture.sha,
      digest: 'sha256:fixture',
      root,
    }),
    /子目录 skills\/nope 在 main 上不存在/,
  )
})

gitTest('groupGitSources puts one repository and branch on one clone', async (t) => {
  const fixture = await makeFixtureRepo(t)
  const alpha = sourceRecord(fixture, 'src_a', 'skills/alpha')
  const beta = sourceRecord(fixture, 'src_b', 'skills/beta')
  const otherBranch = sourceRecord(fixture, 'src_c', 'skills/alpha', { branch: 'dev' })
  const zip = { id: 'src_z', kind: 'zip' }

  const { groups, rejected } = groupGitSources([alpha, beta, otherBranch, zip])

  assert.equal(groups.length, 2, 'one group per branch')
  const grouped = groups.find((group) => group.branch === 'main')
  assert.deepEqual(grouped.sources.map((source) => source.id), ['src_a', 'src_b'])
  assert.equal(rejected.length, 1)
  assert.match(rejected[0].error, /只有 Git 来源/)
})

test('configureLibrary normalizes the per-domain proxy policy and echoes it', () => {
  const applied = configureLibrary({
    downloadTimeoutMs: 120_000,
    checkTimeoutMs: 15_000,
    proxyUrl: 'HTTP_PROXY=http://user:pass@proxy.local:8080',
    proxyDomains: ' GitHub.com \n*.GitHub.com\n\ngithub.com',
  })

  assert.equal(applied.downloadTimeoutMs, 120_000)
  assert.equal(applied.checkTimeoutMs, 15_000)
  assert.equal(applied.proxyUrl, 'http://user:pass@proxy.local:8080')
  assert.deepEqual(applied.proxyDomains, ['github.com', '*.github.com'])

  // Restore the shipped policy for the rest of the suite.
  const restored = configureLibrary({
    downloadTimeoutMs: 600_000,
    checkTimeoutMs: 30_000,
    proxyUrl: '',
    proxyDomains: '',
  })
  assert.equal(restored.proxyUrl, '')
  assert.deepEqual(restored.proxyDomains, [])
})
