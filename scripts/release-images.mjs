import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const INDEX_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]
const MANIFEST_TYPES = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
]
const DIGEST = /^sha256:[a-f0-9]{64}$/
const LEDGER = 'release-ledger.json'

export function parseVersion(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Invalid stable release version: ${version}`)
  }
  return version.split('.').map(BigInt)
}

export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1
  }
  return 0
}

export function versionTags(prefix, version) {
  parseVersion(version)
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(prefix)) throw new Error('Invalid variant prefix')
  const [major, minor] = version.split('.')
  const tags = [`${prefix}-v${version}`, `${prefix}-v${major}.${minor}`, `${prefix}-v${major}`]
  if (tags.some(tag => tag.length > 128)) throw new Error('Version tag exceeds registry limit')
  return tags
}

export function imagePlatforms(index) {
  if (!INDEX_TYPES.includes(index.mediaType) || !Array.isArray(index.manifests)) {
    throw new Error('Expected a multi-architecture image index')
  }
  const platforms = []
  for (const descriptor of index.manifests) {
    if (!DIGEST.test(descriptor.digest)) throw new Error('Invalid child manifest digest')
    const platform = `${descriptor.platform?.os}/${descriptor.platform?.architecture}`
    if (platform === 'unknown/unknown'
        && descriptor.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest') continue
    if (!['linux/amd64', 'linux/arm64'].includes(platform)) {
      throw new Error(`Unexpected image platform: ${platform}`)
    }
    platforms.push(platform)
  }
  if (platforms.sort().join(',') !== 'linux/amd64,linux/arm64') {
    throw new Error('Release requires exactly one amd64 and one arm64 image')
  }
  return platforms
}

export function validateLedger(ledger, version, sha, variants, owner) {
  parseVersion(version)
  if (!Array.isArray(variants) || !variants.length || !ledger
      || ledger.schema !== 1 || ledger.version !== version || ledger.sha !== sha
      || ledger.tag !== `v${version}` || !/^[a-f0-9]{40}$/.test(sha)
      || JSON.stringify(ledger.variants) !== JSON.stringify(variants)
      || !Array.isArray(ledger.images) || ledger.images.length !== variants.length) {
    throw new Error('Release ledger does not match the version, SHA and matrix')
  }
  const seen = new Set()
  const reserved = new Set(variants.map(variant => `${variant.image_name}:${variant.tag_prefix}`))
  for (const variant of variants) {
    const key = `${variant.image_name}-${variant.tag_prefix}`
    if (seen.has(key)) throw new Error(`Duplicate variant: ${key}`)
    seen.add(key)
    const matches = ledger.images.filter(image => image.variant === key)
    const image = matches[0]
    if (matches.length !== 1 || image.repository !== `${owner}/hmpps-${variant.image_name}`
        || !DIGEST.test(image.digest)
        || !Array.isArray(image.platforms)
        || [...image.platforms].sort().join(',') !== 'linux/amd64,linux/arm64') {
      throw new Error(`Invalid image record: ${key}`)
    }
    for (const tag of versionTags(variant.tag_prefix, version)) {
      const key = `${variant.image_name}:${tag}`
      if (reserved.has(key)) throw new Error(`Version tag collides with another variant tag: ${tag}`)
      reserved.add(key)
    }
  }
  return ledger
}

export class Registry {
  constructor(token, actor, origin = 'https://ghcr.io') {
    this.token = token
    this.actor = actor
    this.origin = origin
    this.tokens = new Map()
  }

  async headers(repository) {
    if (this.origin !== 'https://ghcr.io') return {}
    if (!this.tokens.has(repository)) {
      const url = new URL('/token', this.origin)
      url.searchParams.set('service', 'ghcr.io')
      url.searchParams.set('scope', `repository:${repository}:pull,push`)
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30000),
        headers: { Authorization: `Basic ${Buffer.from(`${this.actor}:${this.token}`).toString('base64')}` },
      })
      if (!response.ok) throw new Error(`GHCR authentication failed: HTTP ${response.status}`)
      const data = await response.json()
      if (!data.token) throw new Error('GHCR did not return a registry token')
      this.tokens.set(repository, data.token)
    }
    return { Authorization: `Bearer ${this.tokens.get(repository)}` }
  }

  async manifest(repository, reference, allowMissing = false) {
    const response = await fetch(`${this.origin}/v2/${repository}/manifests/${reference}`, {
      signal: AbortSignal.timeout(30000),
      headers: { ...await this.headers(repository), Accept: [...INDEX_TYPES, ...MANIFEST_TYPES].join(', ') },
    })
    if (allowMissing && response.status === 404) {
      const data = await response.json()
      if (data.errors?.some(error => ['MANIFEST_UNKNOWN', 'NAME_UNKNOWN'].includes(error.code))) return null
    }
    if (!response.ok) throw new Error(`Cannot read ${repository}:${reference}: HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    if (response.headers.get('docker-content-digest') !== digest
        || (reference.startsWith('sha256:') && reference !== digest)) {
      throw new Error(`Manifest digest mismatch: ${repository}:${reference}`)
    }
    return { digest, bytes, index: JSON.parse(bytes.toString()) }
  }

  async verifyImage(image) {
    const source = await this.manifest(image.repository, image.digest)
    const platforms = imagePlatforms(source.index)
    for (const descriptor of source.index.manifests) {
      if (descriptor.platform?.os === 'unknown') continue
      const child = await this.manifest(image.repository, descriptor.digest)
      if (!MANIFEST_TYPES.includes(child.index.mediaType) || !DIGEST.test(child.index.config?.digest)) {
        throw new Error('Invalid platform image manifest')
      }
      const response = await fetch(
        `${this.origin}/v2/${image.repository}/blobs/${child.index.config.digest}`,
        { headers: await this.headers(image.repository), signal: AbortSignal.timeout(30000) },
      )
      if (!response.ok) throw new Error(`Cannot read image configuration: HTTP ${response.status}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== child.index.config.digest) {
        throw new Error('Image configuration digest mismatch')
      }
      const config = JSON.parse(bytes.toString())
      if (config.os !== descriptor.platform.os || config.architecture !== descriptor.platform.architecture) {
        throw new Error('Image configuration does not match platform descriptor')
      }
    }
    return { source, platforms }
  }

  async put(repository, tag, source) {
    const response = await fetch(`${this.origin}/v2/${repository}/manifests/${tag}`, {
      method: 'PUT',
      signal: AbortSignal.timeout(30000),
      headers: { ...await this.headers(repository), 'Content-Type': source.index.mediaType },
      body: source.bytes,
    })
    if (!response.ok) throw new Error(`Cannot publish ${repository}:${tag}: HTTP ${response.status}`)
    const published = await this.manifest(repository, tag)
    if (published.digest !== source.digest) throw new Error(`Published digest mismatch: ${repository}:${tag}`)
  }
}

export async function promoteImages(registry, ledger, histories) {
  const sources = new Map()
  for (const variant of ledger.variants) {
    const image = ledger.images.find(item => item.variant === `${variant.image_name}-${variant.tag_prefix}`)
    const { source } = await registry.verifyImage(image)
    sources.set(image.variant, source)
    const [full] = versionTags(variant.tag_prefix, ledger.version)
    const existing = await registry.manifest(image.repository, full, true)
    if (existing && existing.digest !== image.digest) throw new Error(`Full-version conflict: ${full}`)
  }
  for (const variant of ledger.variants) {
    const image = ledger.images.find(item => item.variant === `${variant.image_name}-${variant.tag_prefix}`)
    const [full] = versionTags(variant.tag_prefix, ledger.version)
    const existing = await registry.manifest(image.repository, full, true)
    if (existing && existing.digest !== image.digest) throw new Error(`Full-version conflict: ${full}`)
    if (!existing) await registry.put(image.repository, full, sources.get(image.variant))
  }
  for (const variant of ledger.variants) {
    const image = ledger.images.find(item => item.variant === `${variant.image_name}-${variant.tag_prefix}`)
    const [, ...aliases] = versionTags(variant.tag_prefix, ledger.version)
    for (const alias of aliases) {
      const choices = [ledger, ...histories].filter(history => history.images.some(previous =>
        previous.variant === image.variant && versionTags(variant.tag_prefix, history.version).includes(alias)))
      choices.sort((left, right) => compareVersions(right.version, left.version))
      const target = choices[0].images.find(previous => previous.variant === image.variant)
      const existing = await registry.manifest(image.repository, alias, true)
      if (existing?.digest === target.digest) continue
      if (existing) {
        const matching = choices.filter(history => history.images.some(previous =>
          previous.variant === image.variant && previous.digest === existing.digest
          && versionTags(variant.tag_prefix, history.version).includes(alias)))
        if (!matching.length) throw new Error(`Unrecognized version alias digest: ${alias}`)
      }
      const source = target.digest === image.digest
        ? sources.get(image.variant) : (await registry.verifyImage(target)).source
      await registry.put(image.repository, alias, source)
    }
  }
}

class GitHub {
  constructor() {
    this.repository = required('GITHUB_REPOSITORY')
    this.token = required('GITHUB_TOKEN')
    this.origin = process.env.GITHUB_API_URL || 'https://api.github.com'
  }

  async request(path, options = {}) {
    const response = await fetch(`${this.origin}/repos/${this.repository}${path}`, {
      signal: AbortSignal.timeout(30000),
      ...options,
      headers: {
        Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', ...options.headers,
      },
    })
    if (!response.ok) throw new Error(`GitHub ${path}: HTTP ${response.status}`)
    return response
  }

  async list(path) {
    const result = []
    for (let page = 1; ; page += 1) {
      const batch = await (await this.request(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)).json()
      if (!Array.isArray(batch)) throw new Error(`Unexpected GitHub list response: ${path}`)
      result.push(...batch)
      if (batch.length < 100) return result
    }
  }

  async release(version, allowMissing = false) {
    const matches = (await this.list('/releases')).filter(release => release.tag_name === `v${version}`)
    if (allowMissing && matches.length === 0) return null
    if (matches.length !== 1) throw new Error(`Expected one release record for v${version}`)
    return matches[0]
  }

  async ledger(release) {
    const assets = await this.list(`/releases/${release.id}/assets`)
    const asset = assets.find(item => item.name === LEDGER)
    if (!asset) return null
    return (await this.request(`/releases/assets/${asset.id}`, {
      headers: { Accept: 'application/octet-stream' },
    })).json()
  }

  async freeze(release, ledger) {
    const existing = await this.ledger(release)
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(ledger)) throw new Error('Frozen release ledger differs')
      return
    }
    const url = new URL(release.upload_url.replace(/\{.*$/, ''))
    if (url.origin !== 'https://uploads.github.com') throw new Error('Unexpected GitHub asset upload origin')
    url.searchParams.set('name', LEDGER)
    const response = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(ledger),
    })
    if (!response.ok) throw new Error(`Cannot freeze release ledger: HTTP ${response.status}`)
  }
}

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

async function matrix(ref) {
  const { parse } = await import('yaml')
  const contents = execFileSync('git', ['show', `${ref}:.github/workflows/build-images.yml`], { encoding: 'utf8' })
  const document = parse(contents)
  return document.jobs['build-scan-push'].strategy.matrix.include
}

function output(name, value) {
  execFileSync('bash', ['-c', 'printf "%s=%s\\n" "$1" "$2" >> "$GITHUB_OUTPUT"', '--', name, value])
}

function releaseSha(version) {
  parseVersion(version)
  const sha = execFileSync('git', ['rev-parse', `v${version}^{commit}`], { encoding: 'utf8' }).trim()
  execFileSync('git', ['merge-base', '--is-ancestor', sha, 'origin/main'])
  return sha
}

export async function dispatchRelease(github, version, sha, request, {
  now = Date.now,
  sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  timeout = 50 * 60 * 1000,
} = {}) {
  parseVersion(version)
  await github.release(version)
  const name = `Release images v${version} (${request})`
  await github.request('/actions/workflows/build-images.yml/dispatches', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: `v${version}`, inputs: { release_version: version, release_request: request } }),
  })
  const started = now()
  const deadline = started + timeout
  const created = encodeURIComponent(`>=${new Date(started).toISOString().slice(0, 10)}`)
  while (now() < deadline) {
    let run
    for (let page = 1; !run; page += 1) {
      const runs = await (await github.request(
        `/actions/workflows/build-images.yml/runs?event=workflow_dispatch&head_sha=${sha}&created=${created}&per_page=100&page=${page}`,
      )).json()
      if (!Array.isArray(runs.workflow_runs)) throw new Error('Invalid workflow run list')
      run = runs.workflow_runs.find(item => item.display_title === name && item.head_sha === sha)
      if (runs.workflow_runs.length < 100) break
    }
    if (run?.status === 'completed') {
      if (run.conclusion !== 'success') throw new Error(`Release image run ${run.id}: ${run.conclusion}`)
      return
    }
    await sleep(15000)
  }
  throw new Error(`Release dispatch timed out: ${name}; inspect and resume the existing version`)
}

async function main(command, versionArgument) {
  if (command === 'record') {
    const version = required('RELEASE_VERSION')
    parseVersion(version)
    versionTags(required('TAG_PREFIX'), version)
    if (!/^[a-z0-9][a-z0-9_.-]*$/.test(required('IMAGE_NAME'))) throw new Error('Invalid image name')
    const image = {
      variant: `${required('IMAGE_NAME')}-${required('TAG_PREFIX')}`,
      repository: `${required('GITHUB_REPOSITORY_OWNER').toLowerCase()}/hmpps-${required('IMAGE_NAME')}`,
      digest: required('IMAGE_DIGEST'),
    }
    if (!DIGEST.test(image.digest)) throw new Error('Invalid image digest')
    const registry = new Registry(required('GITHUB_TOKEN'), required('GITHUB_ACTOR'))
    const { platforms } = await registry.verifyImage(image)
    await mkdir('.release-records', { recursive: true })
    await writeFile(`.release-records/${image.variant}.json`, JSON.stringify({ ...image, platforms }))
    return
  }
  const github = new GitHub()
  if (command === 'preflight') {
    const releases = await github.list('/releases')
    const incomplete = releases.filter(release =>
      release.draft && /^v\d+\.\d+\.\d+$/.test(release.tag_name))
    if (incomplete.length) throw new Error(`Resume incomplete release ${incomplete[0].tag_name} before releasing again`)
    const tags = execFileSync('git', ['tag', '--list', 'v*'], { encoding: 'utf8' }).trim().split('\n')
    const missing = tags.find(tag => /^v\d+\.\d+\.\d+$/.test(tag) && !releases.some(release => release.tag_name === tag))
    if (missing) throw new Error(`Resume ${missing}: its Git tag exists without a release record`)
    const head = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main'], { encoding: 'utf8' }).split(/\s/)[0]
    const checkedOut = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    if (head !== checkedOut) throw new Error('Main advanced; wait for its successful image build')
    const builds = await (await github.request('/actions/workflows/build-images.yml/runs?branch=main&event=push&per_page=100')).json()
    const verified = builds.workflow_runs.find(run => run.head_sha === checkedOut)
    if (!verified || verified.conclusion !== 'success') {
      throw new Error('The checked-out main SHA requires a successful main-push image build')
    }
    const registry = new Registry(required('GITHUB_TOKEN'), required('GITHUB_ACTOR'))
    for (const variant of await matrix('HEAD')) {
      const repository = `${required('GITHUB_REPOSITORY_OWNER').toLowerCase()}/hmpps-${variant.image_name}`
      const source = await registry.manifest(repository, variant.tag_prefix)
      await registry.verifyImage({ repository, digest: source.digest })
    }
    return
  }
  const version = versionArgument || required('RELEASE_VERSION')
  const sha = releaseSha(version)
  if (command === 'dispatch') {
    const request = `${required('GITHUB_RUN_ID')}-${required('GITHUB_RUN_ATTEMPT')}-${Date.now()}`
    if (!await github.release(version, true)) {
      const notes = await (await github.request('/releases/generate-notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag_name: `v${version}`, target_commitish: sha }),
      })).json()
      await github.request('/releases', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag_name: `v${version}`, target_commitish: sha, draft: true,
          name: `v${version}`, body: notes.body }),
      })
    }
    await dispatchRelease(github, version, sha, request)
    return
  }
  const release = await github.release(version)
  const variants = await matrix(`v${version}`)
  const owner = required('GITHUB_REPOSITORY_OWNER').toLowerCase()
  const existing = await github.ledger(release)
  if (existing) validateLedger(existing, version, sha, variants, owner)
  if (command === 'context') {
    if (required('GITHUB_REF') !== `refs/tags/v${version}` || required('GITHUB_SHA') !== sha) {
      throw new Error('Release dispatch must target the exact release tag')
    }
    output('version', version)
    output('sha', sha)
    output('digests', JSON.stringify(Object.fromEntries((existing?.images || []).map(image => [image.variant, image.digest]))))
  } else if (command === 'promote') {
    const files = (await readdir('.release-records')).filter(file => file.endsWith('.json')).sort()
    const images = await Promise.all(files.map(async file => JSON.parse(await readFile(`.release-records/${file}`, 'utf8'))))
    const ledger = { schema: 1, version, tag: `v${version}`, sha, variants, images }
    validateLedger(ledger, version, sha, variants, owner)
    if (existing && JSON.stringify(existing) !== JSON.stringify(ledger)) throw new Error('Recovery changed frozen image records')
    await github.freeze(release, ledger)
    const histories = []
    for (const previous of await github.list('/releases')) {
      if (!previous.draft && /^v\d+\.\d+\.\d+$/.test(previous.tag_name)) {
        const history = await github.ledger(previous)
        if (!history) throw new Error(`Missing ledger for ${previous.tag_name}`)
        validateLedger(history, previous.tag_name.slice(1), history.sha, history.variants, owner)
        histories.push(history)
      }
    }
    await promoteImages(new Registry(required('GITHUB_TOKEN'), required('GITHUB_ACTOR')), ledger, histories)
    if (release.draft) {
      await github.request(`/releases/${release.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ draft: false, make_latest: 'legacy' }),
      })
    }
  } else {
    throw new Error(`Unknown release command: ${command}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2], process.argv[3]).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
