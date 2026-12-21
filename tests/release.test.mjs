import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import semanticRelease from 'semantic-release'
import config from '../release.config.mjs'
import {
  Registry, compareVersions, dispatchRelease, imagePlatforms, parseVersion, promoteImages,
  validateLedger, versionTags,
} from '../scripts/release-images.mjs'

const digest = character => `sha256:${character.repeat(64)}`
const variants = [
  { image_name: 'node', tag_prefix: '24-alpine' },
  { image_name: 'python', tag_prefix: 'python3.13-alpine' },
]
const ledger = (version, character = 'a') => ({
  schema: 1, version, tag: `v${version}`, sha: 'b'.repeat(40), variants,
  images: variants.map(variant => ({
    variant: `${variant.image_name}-${variant.tag_prefix}`,
    repository: `test/hmpps-${variant.image_name}`, digest: digest(character),
    platforms: ['linux/amd64', 'linux/arm64'],
  })),
})

class MemoryRegistry {
  constructor() {
    this.tags = new Map()
    this.writes = []
  }
  async manifest(repository, tag) {
    const value = this.tags.get(`${repository}:${tag}`)
    return value ? { digest: value } : null
  }
  async verifyImage(image) {
    return { source: { digest: image.digest } }
  }
  async put(repository, tag, source) {
    this.writes.push(`${repository}:${tag}`)
    this.tags.set(`${repository}:${tag}`, source.digest)
  }
}

test('stable tag names, including zero-major versions, reject malformed input', () => {
  assert.deepEqual(versionTags('24-alpine', '1.2.3'), ['24-alpine-v1.2.3', '24-alpine-v1.2', '24-alpine-v1'])
  assert.deepEqual(versionTags('24', '0.0.1'), ['24-v0.0.1', '24-v0.0', '24-v0'])
  for (const invalid of ['v1.2.3', '01.2.3', '1.2', '1.2.3-beta.1', '', '1.2.3\n']) {
    assert.throws(() => parseVersion(invalid))
  }
  assert.equal(compareVersions('1.10.0', '1.9.99'), 1)
  assert.throws(() => versionTags('bad/prefix', '1.0.0'))
})

test('ledger requires every unique variant, the original SHA, digest and platforms', () => {
  const original = ledger('1.0.0')
  assert.equal(validateLedger(original, '1.0.0', original.sha, variants, 'test'), original)
  for (const mutate of [
    value => value.images.pop(),
    value => { value.sha = 'c'.repeat(40) },
    value => { value.images[1] = value.images[0] },
    value => { value.images[0].digest = 'not-a-digest' },
    value => { value.images[0].platforms = ['linux/amd64'] },
  ]) {
    const changed = structuredClone(original)
    mutate(changed)
    assert.throws(() => validateLedger(changed, '1.0.0', original.sha, variants, 'test'))
  }
  const collision = ledger('1.0.0')
  collision.variants = [...variants, { image_name: 'node', tag_prefix: '24-alpine-v1' }]
  collision.images.push({
    ...collision.images[0], variant: 'node-24-alpine-v1',
  })
  assert.throws(() => validateLedger(collision, '1.0.0', collision.sha, collision.variants, 'test'), /collides/)
})

test('multi-arch verification distinguishes attestation descriptors from images', () => {
  const index = {
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: ['amd64', 'arm64'].map(architecture => ({
      digest: digest('a'), platform: { os: 'linux', architecture },
    })),
  }
  assert.deepEqual(imagePlatforms(index), ['linux/amd64', 'linux/arm64'])
  index.manifests.push({
    digest: digest('b'), platform: { os: 'unknown', architecture: 'unknown' },
    annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
  })
  assert.equal(imagePlatforms(index).length, 2)
  delete index.manifests[2].annotations
  assert.throws(() => imagePlatforms(index))
  index.manifests.pop()
  index.manifests.pop()
  assert.throws(() => imagePlatforms(index))
})

test('preflight conflicts and registry failures prevent any promotion', async () => {
  const registry = new MemoryRegistry()
  registry.tags.set('test/hmpps-python:python3.13-alpine-v1.0.0', digest('f'))
  await assert.rejects(promoteImages(registry, ledger('1.0.0'), []), /conflict/)
  assert.deepEqual(registry.writes, [])
  registry.manifest = async () => { throw new Error('HTTP 403') }
  await assert.rejects(promoteImages(registry, ledger('1.0.0'), []), /403/)
  assert.deepEqual(registry.writes, [])
})

test('partial full publication resumes the same digests without overwriting completed tags', async () => {
  const registry = new MemoryRegistry()
  const put = registry.put.bind(registry)
  let fail = true
  registry.put = async (repository, tag, source) => {
    if (fail && repository.endsWith('python')) throw new Error('connection lost')
    await put(repository, tag, source)
  }
  await assert.rejects(promoteImages(registry, ledger('1.0.0'), []), /connection/)
  assert.deepEqual(registry.writes, ['test/hmpps-node:24-alpine-v1.0.0'])
  fail = false
  await promoteImages(registry, ledger('1.0.0'), [])
  assert.equal(registry.writes.filter(tag => tag.endsWith('24-alpine-v1.0.0')).length, 1)
  const writes = registry.writes.length
  await promoteImages(registry, ledger('1.0.0'), [])
  assert.equal(registry.writes.length, writes)
})

test('aliases follow minor and major ranges and never regress on old recovery', async () => {
  const registry = new MemoryRegistry()
  const first = ledger('1.1.0', 'a')
  const patch = ledger('1.1.1', 'b')
  const minor = ledger('1.2.0', 'c')
  await promoteImages(registry, first, [])
  await promoteImages(registry, patch, [first])
  await promoteImages(registry, minor, [first, patch])
  await promoteImages(registry, first, [first, patch, minor])
  assert.equal(registry.tags.get('test/hmpps-node:24-alpine-v1.1.0'), digest('a'))
  assert.equal(registry.tags.get('test/hmpps-node:24-alpine-v1.1'), digest('b'))
  assert.equal(registry.tags.get('test/hmpps-node:24-alpine-v1'), digest('c'))
  registry.tags.delete('test/hmpps-node:24-alpine-v1')
  await promoteImages(registry, first, [first, patch, minor])
  assert.equal(registry.tags.get('test/hmpps-node:24-alpine-v1'), digest('c'))
  registry.tags.set('test/hmpps-node:24-alpine-v1', digest('f'))
  await assert.rejects(promoteImages(registry, minor, [first, patch]), /Unrecognized/)
})

test('partial alias publication can be resumed idempotently', async () => {
  const registry = new MemoryRegistry()
  const previous = ledger('1.0.0', 'a')
  const current = ledger('1.0.1', 'b')
  await promoteImages(registry, previous, [])
  const put = registry.put.bind(registry)
  registry.put = async (repository, tag, source) => {
    if (tag === '24-alpine-v1') throw new Error('alias unavailable')
    await put(repository, tag, source)
  }
  await assert.rejects(promoteImages(registry, current, [previous]), /alias unavailable/)
  registry.put = put
  await promoteImages(registry, current, [previous])
  assert.equal(registry.tags.get('test/hmpps-node:24-alpine-v1'), digest('b'))
})

test('dispatch waits for its exact SHA and correlation without dispatching twice', async () => {
  let posts = 0
  let polls = 0
  const github = {
    async release() {},
    async request(_path, options) {
      if (options?.method === 'POST') {
        posts += 1
        assert.equal(JSON.parse(options.body).ref, 'v1.0.0')
        return
      }
      polls += 1
      return { async json() { return { workflow_runs: [
        { id: 1, display_title: 'Release images v1.0.0 (old)', head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success' },
        { id: 2, display_title: 'Release images v1.0.0 (request)', head_sha: 'b'.repeat(40), status: 'completed', conclusion: 'success' },
        { id: 3, display_title: 'Release images v1.0.0 (request)', head_sha: 'a'.repeat(40),
          status: polls === 1 ? 'in_progress' : 'completed', conclusion: 'success' },
      ] } } }
    },
  }
  await dispatchRelease(github, '1.0.0', 'a'.repeat(40), 'request', { sleep: async () => {} })
  assert.equal(posts, 1)
  assert.equal(polls, 2)
})

test('dispatch failures and timeouts remain failures, not successful releases', async () => {
  const github = {
    async release() {},
    async request(_path, options) {
      if (options?.method === 'POST') return
      return { async json() { return { workflow_runs: [
        { id: 3, display_title: 'Release images v1.0.0 (request)', head_sha: 'a'.repeat(40),
          status: 'completed', conclusion: 'failure' },
      ] } } }
    },
  }
  await assert.rejects(dispatchRelease(github, '1.0.0', 'a'.repeat(40), 'request'), /failure/)
  let clock = 0
  await assert.rejects(dispatchRelease(github, '1.0.0', 'a'.repeat(40), 'request', {
    timeout: 1, now: () => clock++, sleep: async () => {},
  }), /timed out/)
})

test('dispatch can find its run beyond the first page of unrelated runs', async () => {
  const pages = []
  const github = {
    async release() {},
    async request(path, options) {
      if (options?.method === 'POST') return
      const page = new URL(path, 'https://api.github.com').searchParams.get('page')
      pages.push(page)
      return { async json() { return { workflow_runs: page === '1'
        ? Array.from({ length: 100 }, () => ({ display_title: 'other run' }))
        : [{ id: 4, display_title: 'Release images v1.0.0 (request)',
          head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success' }] } } }
    },
  }
  await dispatchRelease(github, '1.0.0', 'a'.repeat(40), 'request')
  assert.deepEqual(pages, ['1', '2'])
})

test('release context uses the tagged matrix and rejects unrelated tags and wrong refs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hmpps-release-context-'))
  let releaseLedger = null
  let releases = [{ id: 1, tag_name: 'v1.0.0', draft: true }]
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    const path = new URL(request.url, 'http://localhost').pathname
    if (path === '/repos/test/repo/releases') response.end(JSON.stringify(releases))
    else if (path === '/repos/test/repo/releases/1/assets') {
      response.end(JSON.stringify(releaseLedger ? [{ id: 1, name: 'release-ledger.json' }] : []))
    } else if (path === '/repos/test/repo/releases/assets/1') {
      response.end(JSON.stringify(releaseLedger))
    } else {
      response.statusCode = 404
      response.end('{}')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    git('init', '--initial-branch=main')
    git('config', 'user.name', 'Context test')
    git('config', 'user.email', 'context@example.invalid')
    git('config', 'commit.gpgsign', 'false')
    git('config', 'core.hooksPath', '/dev/null')
    await mkdir(join(directory, '.github/workflows'), { recursive: true })
    const matrix = include => JSON.stringify({ jobs: { 'build-scan-push': { strategy: { matrix: { include } } } } })
    await writeFile(join(directory, '.github/workflows/build-images.yml'), matrix(variants))
    git('add', '.')
    git('commit', '-m', 'feat: base')
    git('tag', 'v1.0.0')
    const sha = git('rev-parse', 'HEAD').trim()
    git('update-ref', 'refs/remotes/origin/main', sha)
    const output = join(directory, 'output')
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'test/repo', GITHUB_REPOSITORY_OWNER: 'test',
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      GITHUB_OUTPUT: output, GITHUB_REF: 'refs/tags/v1.0.0', GITHUB_SHA: sha,
      RELEASE_VERSION: '1.0.0',
    }
    const run = (command, extra = {}) => promisify(execFile)(process.execPath,
      [new URL('../scripts/release-images.mjs', import.meta.url).pathname, command],
      { cwd: directory, env: { ...env, ...extra } })
    await run('context')
    assert.match(await readFile(output, 'utf8'), /digests=\{\}/)
    releaseLedger = { ...ledger('1.0.0'), sha }
    await writeFile(join(directory, '.github/workflows/build-images.yml'), matrix([...variants,
      { image_name: 'node', tag_prefix: '26-alpine' }]))
    git('add', '.github')
    git('commit', '-m', 'feat: next variant')
    git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD').trim())
    await run('context')
    assert.match(await readFile(output, 'utf8'), /node-24-alpine/)
    await assert.rejects(run('context', { GITHUB_REF: 'refs/heads/main' }), /exact release tag/)
    git('checkout', '-b', 'unrelated', sha)
    git('commit', '--allow-empty', '-m', 'feat: unmerged image')
    git('tag', 'v9.0.0')
    await assert.rejects(run('context', {
      GITHUB_REF: 'refs/tags/v9.0.0', GITHUB_SHA: git('rev-parse', 'HEAD').trim(),
      RELEASE_VERSION: '9.0.0',
    }), /merge-base/)
    releases = []
    await assert.rejects(run('preflight'), /Git tag exists without a release record/)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})

test('registry authentication and malformed missing responses are never treated as absent tags', async () => {
  let status = 403
  const server = createServer((_request, response) => {
    response.statusCode = status
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ errors: [{ code: status === 404 ? 'DENIED' : 'MANIFEST_UNKNOWN' }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const registry = new Registry('', '', `http://127.0.0.1:${server.address().port}`)
    await assert.rejects(registry.manifest('test/image', 'tag', true), /HTTP 403/)
    status = 404
    await assert.rejects(registry.manifest('test/image', 'tag', true), /HTTP 404/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('actual semantic-release dry runs analyze first, patch, minor, breaking and non-release commits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hmpps-release-analysis-'))
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const silent = new Writable({ write(_chunk, _encoding, callback) { callback() } })
  try {
    git('init', '--bare', 'origin.git')
    git('init', '--initial-branch=main', 'work')
    const cwd = join(directory, 'work')
    const command = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    command('config', 'user.name', 'Release test')
    command('config', 'user.email', 'release-test@example.invalid')
    command('config', 'commit.gpgsign', 'false')
    command('config', 'core.hooksPath', '/dev/null')
    command('remote', 'add', 'origin', join(directory, 'origin.git'))
    const analyze = () => semanticRelease({
      ...config, repositoryUrl: pathToFileURL(join(directory, 'origin.git')).href,
      plugins: config.plugins.slice(0, 2),
      dryRun: true, ci: false,
    }, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdout: silent, stderr: silent })
    for (const [message, expected] of [
      ['feat: first image release', '1.0.0'],
      ['fix: patch the base', '1.0.1'],
      ['feat: introduce a variant', '1.1.0'],
      ['feat!: break the image interface', '2.0.0'],
      ['docs: update consumers', null],
    ]) {
      command('commit', '--allow-empty', '-m', message)
      command('push', 'origin', 'main')
      const before = command('tag', '--list')
      const result = await analyze()
      assert.equal(result ? result.nextRelease.version : null, expected)
      assert.equal(command('tag', '--list'), before)
      if (expected) {
        command('tag', `v${expected}`)
        command('push', 'origin', `v${expected}`)
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('real local registry preserves index digests, checks child configs and rejects conflicting tags', async () => {
  const id = execFileSync('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::5000',
    'registry@sha256:82f6ff4a7f982960c8aa51617fea3aabc485df6e55cce80d22deb1de36f1bc3c'], { encoding: 'utf8' }).trim()
  try {
    const port = execFileSync('docker', ['port', id, '5000/tcp'], { encoding: 'utf8' }).trim().split(':').at(-1)
    const origin = `http://127.0.0.1:${port}`
    const repository = 'test/hmpps-node'
    const registry = new Registry('', '', origin)
    const encode = object => {
      const bytes = Buffer.from(JSON.stringify(object))
      return { bytes, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` }
    }
    const manifests = []
    for (const architecture of ['amd64', 'arm64']) {
      const configuration = encode({ os: 'linux', architecture, rootfs: { type: 'layers', diff_ids: [] } })
      const upload = await fetch(`${origin}/v2/${repository}/blobs/uploads/`, { method: 'POST' })
      assert.equal(upload.status, 202)
      const location = new URL(upload.headers.get('location'), origin)
      location.searchParams.set('digest', configuration.digest)
      const blob = await fetch(location, { method: 'PUT', body: configuration.bytes })
      assert.equal(blob.status, 201)
      const child = encode({
        schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configuration.digest, size: configuration.bytes.length },
        layers: [],
      })
      const response = await fetch(`${origin}/v2/${repository}/manifests/${child.digest}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/vnd.oci.image.manifest.v1+json' }, body: child.bytes,
      })
      assert.equal(response.status, 201)
      manifests.push({
        mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: child.digest, size: child.bytes.length,
        platform: { os: 'linux', architecture },
      })
    }
    const index = { schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests }
    const source = { ...encode(index), index }
    await registry.put(repository, 'candidate', source)
    const release = ledger('1.0.0')
    release.variants = [variants[0]]
    release.images = [{ ...release.images[0], digest: source.digest }]
    await promoteImages(registry, release, [])
    for (const tag of versionTags('24-alpine', '1.0.0')) {
      assert.equal((await registry.manifest(repository, tag)).digest, source.digest)
    }
    await assert.rejects(registry.verifyImage({ repository, digest: digest('f') }), /HTTP 404/)
  } finally {
    execFileSync('docker', ['stop', id], { stdio: 'pipe' })
  }
})
