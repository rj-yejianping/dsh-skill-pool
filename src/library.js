/**
 * Skill library: install skills from uploads, ZIP archives, and Git repositories.
 *
 * Design notes:
 * - No external binaries for ZIP: the parser below reads the End Of Central
 *   Directory, walks the central directory, and inflates method-8 entries with
 *   `zlib.inflateRawSync`. Method-0 (stored) entries are copied verbatim.
 * - GitHub sources use a sparse checkout: `git clone --depth 1
 *   --filter=blob:none --sparse` plus `sparse-checkout set <subdir>` pulls only
 *   the blobs the source installs, instead of the whole tarball every source of
 *   the same repository would otherwise re-download. The commit id comes from
 *   the clone, so the commits API stays out of the update path.
 * - No mandatory `git` binary: when git is absent, refuses a partial clone, or
 *   the endpoint is blocked, the download degrades down a fixed chain — sparse
 *   checkout (one retry) → full `git clone --depth 1` → GitHub/GitLab tarball
 *   through `fetch` plus the system `tar`. Every stage is timed and the chain is
 *   reported to the panel, so a slow link shows which stage failed instead of a
 *   bare timeout. Self-hosted GitLab and GitHub Enterprise installs are supported
 *   through the same paths, derived from the pasted URL instead of a hard-coded
 *   host.
 * - Everything lands in `$DSH_HOME/resource-pool/library/skills/<name>/`, which
 *   is deliberately NOT `$DSH_HOME/skills`: the resource pool owns its own store
 *   and serves it through its own skill provider (`./provider.js`), so imported
 *   resources never mix with hand-written skills.
 * - Sources record provenance so a source can be checked, updated, or removed.
 *
 * @module dsh-skill-pool/library
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { promisify } from 'node:util'
import { inflateRawSync } from 'node:zlib'

import { dshHome, newId } from './store.js'

const execFileAsync = promisify(execFile)

/** Hard cap for one archive (compressed bytes). */
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
/** Hard cap for one archive's uncompressed payload. */
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024
/** Hard cap for entries in one archive. */
const MAX_ENTRIES = 20_000
/** Default timeout for one download (archive fetch, clone process, tar unpack). */
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000
/** Default timeout for one check request (`ls-remote`, commits API, tree listing). */
const DEFAULT_CHECK_TIMEOUT_MS = 30_000
/** Default delay before the single retry of a failed sparse checkout. */
const DEFAULT_RETRY_DELAY_MS = 2_000
/** Throughput floor (bytes/s) below which a git transfer counts as stalled. */
const LOW_SPEED_LIMIT = 512
/** How long (seconds) throughput may stay under the floor before git gives up. */
const LOW_SPEED_TIME = 60
/** `git` binary; overridable for hosts that keep it off PATH. */
const GIT_BINARY = process.env.DSH_SKILL_POOL_GIT || 'git'

/**
 * Download policy in effect for this process.
 *
 * Module scope because the exported helpers are reached from several routes
 * with no settings object in hand; the host replaces it once at mount time
 * through {@link configureLibrary}. The defaults are the shipped policy, so
 * tests and direct callers keep working without configuring anything.
 */
const policy = {
  downloadTimeoutMs: DEFAULT_DOWNLOAD_TIMEOUT_MS,
  checkTimeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
  retryDelayMs: DEFAULT_RETRY_DELAY_MS,
  proxy: '',
  mirrorPrefix: '',
  logger: null,
}

/** Cached `undici` proxy dispatcher; `undefined` until the first proxied fetch. */
let proxyDispatcher
/** Whether the dispatcher has been probed for the current proxy value. */
let proxyProbed = false

/**
 * Replace the download policy.
 *
 * @param {object} [settings] - host settings; omitted fields keep their value.
 * @param {number} [settings.downloadTimeoutMs] - download timeout in ms.
 * @param {number} [settings.checkTimeoutMs] - check timeout in ms.
 * @param {number} [settings.retryDelayMs] - delay before the sparse retry, in ms.
 * @param {string} [settings.proxy] - proxy URL used by git and HTTP downloads.
 * @param {string} [settings.mirrorPrefix] - prefix prepended to GitHub URLs.
 * @param {object} [settings.logger] - host logger (`warn`/`info`/`debug`).
 * @returns {object} the policy now in effect (without the logger).
 */
export function configureLibrary({ downloadTimeoutMs, checkTimeoutMs, retryDelayMs, proxy, mirrorPrefix, logger } = {}) {
  if (Number.isFinite(downloadTimeoutMs) && downloadTimeoutMs > 0) policy.downloadTimeoutMs = Math.floor(downloadTimeoutMs)
  if (Number.isFinite(checkTimeoutMs) && checkTimeoutMs > 0) policy.checkTimeoutMs = Math.floor(checkTimeoutMs)
  if (Number.isFinite(retryDelayMs) && retryDelayMs >= 0) policy.retryDelayMs = Math.floor(retryDelayMs)
  if (typeof proxy === 'string') {
    const next = proxy.trim()
    if (next !== policy.proxy) {
      policy.proxy = next
      proxyDispatcher = undefined
      proxyProbed = false
    }
  }
  if (typeof mirrorPrefix === 'string') {
    const next = mirrorPrefix.trim()
    // A ghproxy-style prefix is concatenated with an absolute URL, so it must end
    // with the separator; an empty value means "no mirror".
    policy.mirrorPrefix = next.length === 0 ? '' : next.endsWith('/') ? next : `${next}/`
  }
  if (logger !== undefined) policy.logger = logger ?? null
  return { ...policy }
}

/** Write one policy log line through the host logger. Never throws. */
function logLine(level, message) {
  const line = `[skill-pool] ${message}`
  // The host's logger keeps a ring buffer with no exporter attached in a `dsh
  // web` deployment, so a log line there is invisible to whoever debugs a failed
  // download. Mirror to stderr as well: the host's stdout/stderr is the file an
  // operator greps. Structured logging stays best-effort.
  try {
    if (level === 'warn' || level === 'error') console.error(line)
    else console.log(line)
  } catch {
    // A closed stdout must never abort a download.
  }
  const logger = policy.logger
  if (logger === null || logger === undefined) return
  const write = typeof logger[level] === 'function' ? logger[level] : logger.info
  if (typeof write !== 'function') return
  try {
    write.call(logger, line)
  } catch {
    // A logger failure must never abort a download.
  }
}

/** Last few non-empty lines of a detail string, folded onto one line. */
function tailLines(detail, lines = 3) {
  const parts = String(detail ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return parts.slice(-lines).join(' | ')
}

/** Milliseconds as seconds with one decimal, for a stage summary. */
function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`
}

/** Prefix one URL with the configured mirror, when there is one. */
function viaMirror(url) {
  return policy.mirrorPrefix.length > 0 ? `${policy.mirrorPrefix}${url}` : url
}

/** Wait for a delay in ms. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * An error that ends the whole download chain instead of falling through.
 *
 * A wrong sub-directory name is a configuration mistake, not link jitter:
 * retrying it, or retrying a full clone, cannot make the directory appear.
 * @param {string} message - operator-facing message.
 * @returns {Error} error flagged `permanent`.
 */
function permanentError(message) {
  const error = new Error(message)
  error.permanent = true
  return error
}

/**
 * Throw when a requested sub-directory is missing from a checked-out tree.
 * @param {string} base - the repository root inside the work directory.
 * @param {string[]} wanted - requested sub-directories.
 * @param {string} branch - branch name, for the message.
 */
async function assertSubdirs(base, wanted, branch, { tolerant = false } = {}) {
  const missing = []
  for (const dir of wanted) {
    try {
      await stat(join(base, dir))
    } catch {
      missing.push(dir)
    }
  }
  if (missing.length === 0) return []
  // The batched update asks for the list instead of an error: it drops exactly
  // the source that named the missing directory and keeps its siblings.
  if (tolerant) return missing
  const error = permanentError(`子目录 ${missing[0]} 在 ${branch} 上不存在`)
  error.subdir = missing[0]
  throw error
}

/**
 * Stage log of one download: what was tried, in order, how long it took and why
 * each stage failed.
 *
 * The fallback used to be silent, which left a bare archive-leg timeout as the
 * only visible symptom. The panel shows this chain instead.
 *
 * @returns {{steps: Array<object>, run: Function, summary: Function}} trace handle.
 */
function createTrace() {
  const steps = []
  return {
    steps,
    async run(label, fn) {
      const started = Date.now()
      try {
        const value = await fn()
        steps.push({ label, ok: true, ms: Date.now() - started })
        return value
      } catch (error) {
        steps.push({
          label,
          ok: false,
          ms: Date.now() - started,
          detail: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
    summary() {
      return steps
        .map((step) => {
          if (step.ok) return `${step.label}成功（${seconds(step.ms)}）`
          return `${step.label}失败（${seconds(step.ms)}：${tailLines(step.detail)}）`
        })
        .join(' → ')
    },
  }
}

/**
 * `fetch` dispatcher for the configured proxy.
 *
 * Node's `fetch` ignores `http_proxy`/`https_proxy`, so a proxy only reaches
 * HTTP downloads through an undici dispatcher. `undici` ships with the host but
 * is imported lazily: without it, git subprocesses still go through the proxy
 * and HTTP downloads go direct, with one warning.
 *
 * @returns {Promise<object|undefined>} dispatcher, or `undefined` for a direct fetch.
 */
async function proxyDispatcherFor() {
  if (policy.proxy.length === 0) return undefined
  if (!proxyProbed) {
    proxyProbed = true
    try {
      const { ProxyAgent } = await import('undici')
      proxyDispatcher = new ProxyAgent(policy.proxy)
    } catch {
      proxyDispatcher = null
      logLine('warn', '代理已配置，但当前环境没有 undici：HTTP 下载将直连，git 子进程仍走代理')
    }
  }
  return proxyDispatcher ?? undefined
}

/** `dispatcher` fetch option for the configured proxy, or an empty object. */
async function dispatcherOption() {
  const dispatcher = await proxyDispatcherFor()
  return dispatcher === undefined ? {} : { dispatcher }
}

/**
 * Directory holding every skill the resource pool owns.
 *
 * It lives beside the state file, never inside `$DSH_HOME/skills`, so the
 * system filesystem provider cannot see (or accidentally gate) these skills.
 *
 * @returns {string} absolute library root.
 */
export function librarySkillsRoot() {
  return join(dshHome(), 'resource-pool', 'library', 'skills')
}

/**
 * Backwards-compatible alias of {@link librarySkillsRoot}.
 * @returns {string} absolute library root.
 */
export function skillsRoot() {
  return librarySkillsRoot()
}

/**
 * Normalize a label into a kebab-case name.
 * @param {unknown} value - candidate label.
 * @returns {string} kebab-case name, or ''.
 */
export function slugify(value) {
  if (typeof value !== 'string') return ''
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/**
 * Reject a path that could escape the target directory (zip-slip).
 * @param {unknown} value - candidate relative path.
 * @returns {string} normalized posix relative path, or '' when unsafe.
 */
export function safeRelativePath(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim().replace(/\\/g, '/')
  if (trimmed.length === 0) return ''
  if (trimmed.startsWith('/') || /^[A-Za-z]:\//.test(trimmed)) return ''
  const normalized = posix.normalize(trimmed)
  if (normalized.length === 0 || normalized === '.' || normalized.startsWith('..')) return ''
  if (normalized.split('/').includes('..')) return ''
  return normalized.replace(/^\/+/, '')
}

/** YAML block-scalar header: `>`, `|`, optionally with chomping (`-`/`+`) and indentation. */
const BLOCK_SCALAR = /^([>|])([+-]?)(\d*)$/

/** Whether one line starts a new top-level frontmatter key. */
const TOP_LEVEL_KEY = /^[A-Za-z][A-Za-z0-9_-]*\s*:/

/** Whether one line is indented (part of a multi-line value). */
function isIndented(line) {
  return line.length > 0 && (line[0] === ' ' || line[0] === '\t')
}

/** Strip one pair of matching YAML quotes. */
function unquote(value) {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return value.slice(1, -1)
  }
  return value
}

/**
 * Parse raw skill Markdown into frontmatter metadata and body.
 *
 * Real-world `SKILL.md` files routinely wrap `description` in a YAML block
 * scalar (`description: >` / `|-`) or continue a plain scalar on the next line.
 * A naive line split would read the indicator itself as the description, so the
 * parser resolves those forms and records each key's line span. The raw block is
 * returned unchanged so an install can keep keys this module does not
 * understand (`metadata`, nested YAML) instead of rewriting them away.
 *
 * @param {string} text - markdown document.
 * @returns {{meta: Record<string, string>, body: string, hadFrontmatter: boolean,
 *   frontmatter: string, spans: Record<string, {start: number, end: number}>}} parsed document.
 */
export function parseSkillDocument(text) {
  const source = typeof text === 'string' ? text : ''
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source)
  if (match === null) return { meta: {}, body: source, hadFrontmatter: false, frontmatter: '', spans: {} }
  const lines = match[1].split(/\r?\n/)
  const meta = {}
  const spans = {}
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (isIndented(line) || !TOP_LEVEL_KEY.test(line)) {
      index += 1
      continue
    }
    const field = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
    if (field === null) {
      index += 1
      continue
    }
    const key = field[1]
    const raw = field[2].trim()
    const start = index
    index += 1

    // Gather the value's continuation lines: indented lines, plus blank lines
    // that are followed by more indented content (a blank line inside a block).
    const collected = []
    let lastMeaningful = start
    while (index < lines.length) {
      const next = lines[index]
      if (next.trim().length === 0) {
        collected.push('')
        index += 1
        continue
      }
      if (!isIndented(next)) break
      collected.push(next.trim())
      lastMeaningful = index
      index += 1
    }
    // Trailing blanks belong to chomping, not to the value or the span.
    if (collected.length > 0) {
      let end = collected.length
      while (end > 0 && collected[end - 1].length === 0) end -= 1
      collected.length = end
    }
    spans[key] = { start, end: lastMeaningful + 1 }

    const block = BLOCK_SCALAR.exec(raw)
    let value
    if (block !== null) {
      // Folded joins with spaces, literal keeps newlines; blank lines survive as
      // paragraph breaks in both styles.
      if (block[1] === '>') {
        const parts = []
        let blanks = 0
        for (const entry of collected) {
          if (entry.length === 0) {
            blanks += 1
            continue
          }
          if (parts.length > 0) parts.push(blanks > 0 ? '\n'.repeat(blanks) : ' ')
          parts.push(entry)
          blanks = 0
        }
        value = parts.join('')
      } else {
        value = collected.join('\n')
      }
      value = value.replace(/\s+$/, '')
    } else if (collected.length > 0) {
      // A plain scalar continued on indented lines folds into one line.
      value = [raw, ...collected.filter((entry) => entry.length > 0)].join(' ')
    } else {
      value = unquote(raw)
    }
    meta[key] = value
  }
  return { meta, body: source.slice(match[0].length), hadFrontmatter: true, frontmatter: match[1], spans }
}

/** Write one file atomically. */
async function writeAtomic(path, content) {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, content)
  await rename(temporary, path)
}

/**
 * Parse one ZIP archive into in-memory entries.
 *
 * Supports stored (0) and deflate (8) entries, which covers every archive
 * produced by `zip`, GitHub's "Download ZIP", and most tooling.
 *
 * @param {Buffer|Uint8Array} buffer - archive bytes.
 * @returns {Array<{path: string, data: Buffer}>} regular-file entries.
 */
export function parseZip(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (data.length === 0 || data.length > MAX_ARCHIVE_BYTES) throw new Error('ZIP 文件为空或超过 64MB 上限')

  // Locate the End Of Central Directory record (scan back over the comment).
  let eocd = -1
  const stop = Math.max(0, data.length - 0xffff - 22)
  for (let at = data.length - 22; at >= stop; at -= 1) {
    if (data.readUInt32LE(at) === 0x06054b50) {
      eocd = at
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件')

  const entryCount = data.readUInt16LE(eocd + 10)
  const directoryOffset = data.readUInt32LE(eocd + 16)
  if (entryCount > MAX_ENTRIES) throw new Error('ZIP 条目过多')

  const entries = []
  let total = 0
  let cursor = directoryOffset
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > data.length || data.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP 中央目录损坏')
    const method = data.readUInt16LE(cursor + 10)
    const compressedSize = data.readUInt32LE(cursor + 20)
    const uncompressedSize = data.readUInt32LE(cursor + 24)
    const nameLength = data.readUInt16LE(cursor + 28)
    const extraLength = data.readUInt16LE(cursor + 30)
    const commentLength = data.readUInt16LE(cursor + 32)
    const localOffset = data.readUInt32LE(cursor + 42)
    const name = data.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength

    const safe = safeRelativePath(name)
    if (safe.length === 0) continue // directories, macOS junk, unsafe paths
    if (name.endsWith('/')) continue

    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP 本地头损坏')
    const localNameLength = data.readUInt16LE(localOffset + 26)
    const localExtraLength = data.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + localNameLength + localExtraLength
    const raw = data.subarray(start, start + compressedSize)
    let content
    if (method === 0) content = Buffer.from(raw)
    else if (method === 8) content = inflateRawSync(raw, { maxOutputLength: 32 * 1024 * 1024 })
    else throw new Error(`ZIP 使用了不支持的压缩方式 ${method}（仅支持 store/deflate）`)
    if (content.length !== uncompressedSize && uncompressedSize !== 0) {
      throw new Error('ZIP 解压长度不匹配')
    }
    total += content.length
    if (total > MAX_UNCOMPRESSED_BYTES) throw new Error('ZIP 解压后体积过大')
    entries.push({ path: safe, data: content })
  }
  if (entries.length === 0) throw new Error('ZIP 里没有可用文件')
  return entries
}

/**
 * Group a flat file list into skill bundles.
 *
 * A bundle is either `<name>/SKILL.md` (plus siblings) or a top-level `<name>.md`.
 * A leading common root directory (an archive's single top folder) is stripped.
 *
 * @param {Array<{path: string, data: Buffer|string}>} files - files with relative paths.
 * @returns {Array<{name: string, files: Array<{path: string, data: Buffer|string}>}>} bundles.
 */
export function groupSkillBundles(files) {
  /** @type {Array<{path: string, data: Buffer|string}>} */
  const list = files
    .filter((file) => typeof file?.path === 'string' && safeRelativePath(file.path).length > 0)
    .map((file) => ({ path: safeRelativePath(file.path), data: file.data }))
  if (list.length === 0) return []

  // Strip one shared top-level directory when every path sits below it (an
  // archive's single root folder, e.g. "repo-main/...").
  const roots = new Set(list.map((file) => file.path.split('/')[0]))
  const strip = roots.size === 1
    && list.every((file) => file.path.includes('/'))
    && !list.some((file) => file.path.split('/').pop() === 'SKILL.md' && file.path.split('/').length === 2)
    ? [...roots][0]
    : ''
  const stripped = strip.length > 0
    ? list.map((file) => ({ ...file, path: file.path.split('/').slice(1).join('/') }))
    : list

  // Every directory that directly contains SKILL.md is one bundle root.
  /** @type {string[]} */
  const rootsWithSkill = []
  for (const file of stripped) {
    const parts = file.path.split('/')
    if (parts[parts.length - 1] !== 'SKILL.md') continue
    const dir = parts.slice(0, -1).join('/')
    rootsWithSkill.push(dir)
  }
  // Drop nested roots: a skill inside another skill's directory belongs to the inner one.
  const roots2 = rootsWithSkill.filter((dir) => !rootsWithSkill.some((other) => other !== dir && (other === '' ? true : dir.startsWith(other + '/'))))

  // Flat "<name>.md" files count as skills only when no SKILL.md bundle exists,
  // so a repository README never becomes a skill next to real bundles.
  const flatMarkdown = roots2.length === 0
    ? stripped.filter((file) => file.path.split('/').length === 1 && file.path.toLowerCase().endsWith('.md'))
    : []
  if (roots2.length === 0 && flatMarkdown.length === 0) return []
  const bundles = []
  for (const dir of roots2) {
    if (dir.length > 0) {
      const prefix = dir + '/'
      const members = stripped.filter((file) => file.path.startsWith(prefix))
      if (members.length === 0) continue
      bundles.push({
        name: dir.split('/').pop(),
        files: members.map((file) => ({ path: file.path.slice(prefix.length), data: file.data })),
      })
      continue
    }
    // The upload root itself is the bundle. Its members are every file that does
    // not belong to a nested skill root — subdirectories included. Restricting
    // this to depth 1 silently dropped `scripts/` and `references/` of a
    // root-level skill.
    const nested = rootsWithSkill.filter((other) => other.length > 0)
    const members = stripped.filter((file) => !nested.some((root) => file.path.startsWith(root + '/')))
    if (members.length === 0) continue
    // Never derive the name from the filename `SKILL.md` (that produced "SKILL");
    // prefer the name the document declares.
    const document = members.find((file) => file.path === 'SKILL.md')
    const declared = document === undefined
      ? ''
      : slugify(parseSkillDocument(Buffer.isBuffer(document.data) ? document.data.toString('utf8') : String(document.data)).meta.name ?? '')
    bundles.push({ name: declared.length > 0 ? declared : 'skill', files: members })
  }
  for (const file of flatMarkdown) {
    bundles.push({ name: file.path.replace(/\.md$/i, ''), files: [{ path: 'SKILL.md', data: file.data }] })
  }
  return bundles
}

/**
 * Content digest of one skill bundle (order-independent over file paths).
 * @param {Array<{path: string, data: Buffer|string}>} files - bundle files.
 * @returns {string} `sha256:<hex>` digest.
 */
export function bundleDigest(files) {
  const list = Array.isArray(files) ? files : []
  const hash = createHash('sha256')
  for (const file of [...list].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
    hash.update(file.path)
    hash.update('\u0000')
    hash.update(Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data)))
    hash.update('\u0000')
  }
  return `sha256:${hash.digest('hex').slice(0, 32)}`
}

/**
 * Rebuild a skill document, keeping every frontmatter key the author wrote.
 *
 * Only two keys are rewritten: `name` becomes the canonical kebab-case value and
 * `description` becomes the effective single-line description. Each key's whole
 * line span is dropped first, so a block scalar (`description: >` plus its
 * indented lines) is removed as a unit instead of leaving orphaned lines behind.
 * Every other key — including nested YAML such as `metadata:` — survives verbatim.
 *
 * @param {{meta: Record<string, string>, body: string, hadFrontmatter: boolean,
 *   frontmatter: string, spans?: Record<string, {start: number, end: number}>}} parsed - parsed document.
 * @param {string} name - canonical skill name.
 * @param {string} description - effective description (collapsed to one line).
 * @returns {string} document to write.
 */
function renderSkillDocument(parsed, name, description) {
  // A YAML plain scalar cannot hold a newline; catalogs want one line anyway.
  const line = description.replace(/\s+/g, ' ').trim()
  const lines = parsed.hadFrontmatter ? parsed.frontmatter.split(/\r?\n/) : []
  const dropped = new Set()
  for (const key of ['name', 'description']) {
    const span = parsed.spans?.[key]
    if (span === undefined) continue
    for (let index = span.start; index < span.end; index += 1) dropped.add(index)
  }
  const kept = lines.filter((_line, index) => !dropped.has(index))
  const header = [`name: ${name}`, ...(line.length > 0 ? [`description: ${line}`] : [])]
  const block = [...header, ...kept].join('\n').replace(/^\n+/, '').replace(/\n+$/, '')
  return `---\n${block}\n---\n\n${parsed.body.replace(/^\s+/, '')}`
}

/**
 * Install one skill bundle onto disk.
 * @param {object} options - install options.
 * @param {string} options.name - skill name.
 * @param {Array<{path: string, data: Buffer|string}>} options.files - bundle files (`SKILL.md` required).
 * @param {boolean} [options.overwrite] - replace an existing bundle.
 * @param {string} [options.root] - library root override.
 * @returns {Promise<{name: string, description: string, dir: string, digest: string}>} installed skill.
 */
export async function installSkillBundle({ name, files, overwrite = false, root, defaultName = '', defaultDescription = '' } = {}) {
  const skillName = slugify(name) || slugify(defaultName)
  if (skillName.length === 0) throw new Error(`技能名 "${name}" 无法转为 kebab-case`)
  const primary = files.find((file) => file.path === 'SKILL.md')
  if (primary === undefined) throw new Error(`技能 ${skillName} 缺少 SKILL.md`)
  const text = Buffer.isBuffer(primary.data) ? primary.data.toString('utf8') : String(primary.data)
  const parsed = parseSkillDocument(text)
  // The upload dialog may supply the missing fields; frontmatter always wins.
  const description = (parsed.meta.description ?? defaultDescription ?? '').toString().trim()
  if (description.length === 0) throw new Error(`技能 ${skillName} 的 SKILL.md 缺少 description`)
  const frontmatterName = slugify(parsed.meta.name ?? '') || slugify(defaultName) || skillName
  const finalName = frontmatterName.length > 0 ? frontmatterName : skillName

  const base = typeof root === 'string' && root.length > 0 ? root : librarySkillsRoot()
  const dir = join(base, finalName)
  if (!overwrite) {
    try {
      await stat(join(dir, 'SKILL.md'))
      throw new Error(`技能 ${finalName} 已存在；勾选「覆盖」后再导入`)
    } catch (error) {
      if (error instanceof Error && error.message.includes('已存在')) throw error
    }
  }
  // Replace instead of merging: a re-import must not leave stale bundle files.
  if (overwrite) await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  await writeAtomic(join(dir, 'SKILL.md'), renderSkillDocument(parsed, finalName, description))
  for (const file of files) {
    if (file.path === 'SKILL.md') continue
    const relative = safeRelativePath(file.path)
    if (relative.length === 0) continue
    const target = join(dir, relative)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, file.data)
  }
  const digest = bundleDigest([
    { path: 'SKILL.md', data: renderSkillDocument(parsed, finalName, description) },
    ...files.filter((file) => file.path !== 'SKILL.md'),
  ])
  return { name: finalName, description, dir, digest }
}

/** Turn one install error into the API's `{name, error}` shape. */
function failureOf(bundleName, error) {
  return { name: String(bundleName), error: error instanceof Error ? error.message : String(error) }
}

/**
 * Install every bundle found in a flat file list.
 * @returns {Promise<{installed: string[], failures: Array<{name: string, error: string}>, digests: Record<string, string>}>} result.
 */
async function installAllBundles({ files, overwrite = false, root, defaults = {} }) {
  const bundles = groupSkillBundles(files)
  if (bundles.length === 0) throw new Error('没有找到技能：需要一个包含 SKILL.md 的目录，或顶层 *.md 文件')
  const installed = []
  const failures = []
  const digests = {}
  for (const bundle of bundles) {
    try {
      // A name/description typed in the dialog only makes sense for one bundle.
      const single = bundles.length === 1
      const skill = await installSkillBundle({
        name: bundle.name,
        files: bundle.files,
        overwrite,
        root,
        defaultName: single ? defaults.name ?? '' : '',
        defaultDescription: single ? defaults.description ?? '' : '',
      })
      installed.push(skill.name)
      digests[skill.name] = skill.digest
    } catch (error) {
      failures.push(failureOf(bundle.name, error))
    }
  }
  if (installed.length === 0) throw new Error(`技能安装失败：${failures.map((failure) => `${failure.name}: ${failure.error}`).join('; ')}`)
  return { installed, failures, digests }
}

/**
 * Install skills from a list of uploaded files.
 * @param {{files: Array<{path: string, content: string}>, overwrite?: boolean, root?: string, name?: string, description?: string, scope?: object}} options - install options.
 * @returns {Promise<{installed: string[], failures: Array<{name: string, error: string}>, digests: Record<string, string>}>} installation result.
 */
export async function installFromFiles({ files, overwrite = false, root, name = '', description = '' } = {}) {
  const list = (Array.isArray(files) ? files : []).filter((file) => typeof file?.content === 'string')
  if (list.length === 0) throw new Error('没有可上传的文件内容')
  const normalized = list.map((file) => ({ path: safeRelativePath(file.path) || 'SKILL.md', data: file.content }))
  return installAllBundles({ files: normalized, overwrite, root, defaults: { name, description } })
}

/**
 * Install skills from a ZIP archive (base64).
 * @param {{archiveBase64: string, overwrite?: boolean, root?: string, label?: string, scope?: object}} options - install options.
 * @returns {Promise<{installed: string[], failures: Array<{name: string, error: string}>, digests: Record<string, string>}>} installation result.
 */
export async function installFromZip({ archiveBase64, overwrite = false, root, label } = {}) {
  if (typeof archiveBase64 !== 'string' || archiveBase64.length === 0) throw new Error('缺少 archiveBase64')
  const buffer = Buffer.from(archiveBase64, 'base64')
  const entries = parseZip(buffer)
  return installAllBundles({ files: entries, overwrite, root })
}

/**
 * Parse a GitHub/GitLab repository URL.
 * @param {unknown} value - repository URL.
 * @returns {{provider: 'github'|'gitlab', project: string, host: string}} parsed repository.
 */
/**
 * Parse a repository URL into the endpoints needed to download and check it.
 *
 * Self-hosted installs are first-class: the host comes from the URL, so an
 * internal GitLab (`https://git.example.com/group/repo`) works exactly like
 * gitlab.com. A pasted browser URL is understood too — GitLab's
 * `/-/tree/<branch>/<subdir>` and `/-/blob/...` shapes are stripped back to the
 * project, and the branch/sub-directory they encode are returned as hints.
 *
 * @param {unknown} value - repository URL (https, ssh scp-like, or a web URL).
 * @param {{provider?: 'auto'|'gitlab'|'github'}} [options] - provider override.
 * @returns {{provider: 'github'|'gitlab', project: string, host: string, origin: string,
 *   apiBase: string, branchHint: string, subdirHint: string}} parsed repository.
 */
export function parseRepoUrl(value, { provider: forced = 'auto' } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error('缺少仓库 URL')
  let url = value.trim()
  // scp-like SSH form: git@host:group/repo.git
  const ssh = /^git@([^:]+):(.+)$/.exec(url)
  if (ssh !== null) url = `https://${ssh[1]}/${ssh[2]}`
  // Bare host/path without a scheme is a common paste; assume https.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`

  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('仓库 URL 无效，需要 https://<host>/<group>/<repo>')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仓库地址只支持 http/https')
  }

  let segments = parsed.pathname.split('/').filter((part) => part.length > 0)

  const host = parsed.hostname.toLowerCase()
  const origin = `${parsed.protocol}//${parsed.host}`
  // `hostLabel` keeps an explicit port, which self-hosted instances often use.
  const hostLabel = parsed.host.toLowerCase()
  const looksGithub = host === 'github.com' || host.endsWith('.github.com')

  // A `/-/tree/...` marker is GitLab's canonical web path, so it decides the
  // provider even on an unknown (self-hosted) host.
  const gitlabMarker = segments.indexOf('-')
  const hasGitlabMarker = gitlabMarker > 0
    && (segments[gitlabMarker + 1] === 'tree' || segments[gitlabMarker + 1] === 'blob' || segments[gitlabMarker + 1] === 'src')
  // GitHub (and GitHub Enterprise) put the same information directly after the
  // two-segment project: `/<owner>/<repo>/tree/<branch>/<path>`.
  const hasGithubMarker = segments.length > 2 && (segments[2] === 'tree' || segments[2] === 'blob' || segments[2] === 'raw')

  // Explicit choice wins, then the URL shape, then the host.
  const provider = forced === 'github' || forced === 'gitlab'
    ? forced
    : hasGitlabMarker
      ? 'gitlab'
      : looksGithub || hasGithubMarker
        ? 'github'
        : 'gitlab'

  // Keep the branch and sub-directory a browser URL already names, so pasting a
  // link to one skill imports exactly that skill.
  let branchHint = ''
  let subdirHint = ''
  if (provider === 'gitlab') {
    if (hasGitlabMarker) {
      const rest = segments.slice(gitlabMarker + 2)
      branchHint = rest[0] ?? ''
      subdirHint = rest.slice(1).join('/')
      segments = segments.slice(0, gitlabMarker)
    }
  } else if (hasGithubMarker) {
    const rest = segments.slice(3)
    branchHint = rest[0] ?? ''
    subdirHint = rest.slice(1).join('/')
    segments = segments.slice(0, 2)
  } else if (looksGithub && segments.length > 2) {
    // A github.com URL with extra path but no recognised marker: treat the
    // trailing segments as junk rather than a longer project name, because a
    // GitHub project is always exactly two segments.
    segments = segments.slice(0, 2)
  }

  if (segments.length > 0 && /\.git$/i.test(segments[segments.length - 1])) {
    segments[segments.length - 1] = segments[segments.length - 1].replace(/\.git$/i, '')
  }
  const project = segments.join('/')
  if (project.split('/').length < 2) throw new Error('仓库 URL 需要包含 owner/repo（GitLab 支持多级 group）')
  // GitHub answers `tree|blob|raw` in the branch position with a Git ref name, so
  // an empty one would build a nonsense archive URL.
  if (branchHint === 'tree' || branchHint === 'blob' || branchHint === 'raw') branchHint = ''
  // A link to a file (`.../blob/main/skills/x/SKILL.md`) points at the file, but
  // the importer needs its directory.
  if (/\.md$/i.test(subdirHint)) subdirHint = subdirHint.split('/').slice(0, -1).join('/')

  const apiBase =
    provider === 'github'
      ? host === 'github.com'
        ? 'https://api.github.com'
        : `${origin}/api/v3`
      : `${origin}/api/v4`
  return { provider, project, host, hostLabel, origin, apiBase, branchHint, subdirHint }
}

/**
 * Where to fetch one branch's tarball.
 * @param {object} repo - `parseRepoUrl` result.
 * @param {string} branch - branch name.
 * @returns {string} archive URL.
 */
function archiveUrlOf(repo, branch) {
  if (repo.provider === 'github') {
    // codeload is the documented fast path on github.com; GHE serves the same
    // archive from the web origin, and so does a local `file://` fixture used by
    // the tests, which must never reach the network.
    const remote = /^https?:/i.test(repo.origin) && repo.host === 'github.com'
      ? `https://codeload.github.com/${repo.project}/tar.gz/refs/heads/${encodeURIComponent(branch)}`
      : `${repo.origin}/${repo.project}/archive/refs/heads/${encodeURIComponent(branch)}.tar.gz`
    return viaMirror(remote)
  }
  return viaMirror(`${repo.apiBase}/projects/${encodeURIComponent(repo.project)}/repository/archive.tar.gz?sha=${encodeURIComponent(branch)}`)
}

/**
 * Where to ask for one branch's head commit.
 * @param {object} repo - `parseRepoUrl` result.
 * @param {string} branch - branch name.
 * @returns {string} commits API URL.
 */
function commitsUrlOf(repo, branch) {
  if (repo.provider === 'github') return `${repo.apiBase}/repos/${repo.project}/commits/${encodeURIComponent(branch)}`
  return `${repo.apiBase}/projects/${encodeURIComponent(repo.project)}/repository/commits/${encodeURIComponent(branch)}`
}

/** HTTP headers for one provider. */
function providerHeaders(provider, token) {
  if (typeof token !== 'string' || token.length === 0) return { 'user-agent': 'dsh-skill-pool' }
  if (provider === 'github') return { 'user-agent': 'dsh-skill-pool', authorization: `Bearer ${token}` }
  return { 'user-agent': 'dsh-skill-pool', 'PRIVATE-TOKEN': token }
}

/** Download one archive with the download timeout. */
async function fetchBuffer(url, headers) {
  const dispatcher = await proxyDispatcherFor()
  const response = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(policy.downloadTimeoutMs),
    ...(dispatcher === undefined ? {} : { dispatcher }),
  })
  if (!response.ok) {
    const hint = response.status === 404 ? '（仓库或分支不存在，或私有仓库缺少 token）' : ''
    const error = new Error(`下载失败：HTTP ${response.status}${hint}`)
    // Callers need the status to tell "this instance forbids archives" apart from
    // a genuine failure.
    error.status = response.status
    error.url = url
    throw error
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error('仓库归档超过 64MB 上限')
  return buffer
}

/** Whether an archive download failed because the instance forbids archives. */
function isArchiveBlocked(error) {
  const status = error?.status
  // GitLab answers 406 when repository archives are disabled or filtered by a
  // proxy; 403/415 show up on hardened instances as well.
  return status === 406 || status === 403 || status === 415
}

/** Fetch one GitLab API document as JSON, on the check timeout. */
async function gitlabJson(repo, path, token) {
  const dispatcher = await proxyDispatcherFor()
  const response = await fetch(`${repo.apiBase}${path}`, {
    headers: providerHeaders(repo.provider, token),
    signal: AbortSignal.timeout(policy.checkTimeoutMs),
    ...(dispatcher === undefined ? {} : { dispatcher }),
  })
  if (!response.ok) {
    const hint = response.status === 404 ? '（仓库或分支不存在，或私有仓库缺少 token）' : ''
    const error = new Error(`读取仓库失败：HTTP ${response.status}${hint}`)
    error.status = response.status
    throw error
  }
  return response.json()
}

/**
 * Read a whole GitLab repository through the API instead of its archive.
 *
 * Some hardened self-hosted instances answer 406 on
 * `/repository/archive.*` while the rest of the API works fine. The recursive
 * tree plus per-file `raw` endpoints reconstruct the same file list, so a repo
 * that cannot be archived can still be imported.
 *
 * @param {object} repo - `parseRepoUrl` result (gitlab only).
 * @param {string} branch - branch or tag name.
 * @param {string} token - access token.
 * @returns {Promise<Array<{path: string, data: Buffer}>>} files, relative to the repository root.
 */
async function readTreeViaApi(repo, branch, token) {
  const project = encodeURIComponent(repo.project)
  const entries = []
  for (let page = 1; page <= 100; page += 1) {
    const rows = await gitlabJson(
      repo,
      `/projects/${project}/repository/tree?ref=${encodeURIComponent(branch)}&recursive=true&per_page=100&page=${page}`,
      token,
    )
    if (!Array.isArray(rows) || rows.length === 0) break
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      if (row.type !== 'blob' || typeof row.path !== 'string' || row.path.length === 0) continue
      entries.push(row.path)
      if (entries.length > MAX_ENTRIES) throw new Error('仓库文件过多')
    }
    if (rows.length < 100) break
  }
  if (entries.length === 0) throw new Error('仓库里没有文件')

  const files = []
  const queue = entries.slice()
  const worker = async () => {
    for (;;) {
      const path = queue.shift()
      if (path === undefined) return
      const dispatcher = await proxyDispatcherFor()
      const response = await fetch(
        `${repo.apiBase}/projects/${project}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(branch)}`,
        {
          headers: providerHeaders(repo.provider, token),
          signal: AbortSignal.timeout(policy.downloadTimeoutMs),
          ...(dispatcher === undefined ? {} : { dispatcher }),
        },
      )
      if (!response.ok) {
        const error = new Error(`读取 ${path} 失败：HTTP ${response.status}`)
        error.status = response.status
        throw error
      }
      files.push({ path, data: Buffer.from(await response.arrayBuffer()) })
    }
  }
  // A small pool keeps a 40-file repo fast without hammering the instance.
  await Promise.all([worker(), worker(), worker(), worker()])
  return files
}

/**
 * Resolve the remote commit id of one branch without downloading the archive.
 *
 * This is what makes "check for updates" cheap: one lookup per source instead of
 * a full tarball download. GitHub sources ask git first ({@link remoteShaViaGit}),
 * which is a single small response; the endpoint below comes from the parsed URL,
 * so the API fallback works against gitlab.com, a self-hosted GitLab, or GitHub
 * Enterprise alike.
 *
 * @param {object} options - lookup options.
 * @param {object} options.repo - `parseRepoUrl` result.
 * @param {string} options.branch - branch name.
 * @param {string} [options.token] - access token.
 * @returns {Promise<string>} commit id.
 */
async function resolveRemoteSha({ repo, branch, token }) {
  // `git ls-remote` answers one line instead of the commits API's ~30 KB JSON,
  // which is most of the wait on a slow link and keeps the lookup out of the
  // unauthenticated rate limit. Branches only: the helper throws for a tag or a
  // missing ref so the API path below still answers those.
  if (repo.provider === 'github' && await gitAvailable()) {
    try {
      return await remoteShaViaGit({ repo, branch, token })
    } catch {
      // Fall through: no git endpoint, a tag, or a host that refuses ls-remote.
    }
  }
  const url = commitsUrlOf(repo, branch)
  const headers = repo.provider === 'github'
    ? { ...providerHeaders(repo.provider, token), accept: 'application/vnd.github+json' }
    : providerHeaders(repo.provider, token)
  const response = await fetch(viaMirror(url), {
    headers,
    signal: AbortSignal.timeout(policy.checkTimeoutMs),
    ...(await dispatcherOption()),
  })
  if (!response.ok) {
    const hint = response.status === 404 ? '（仓库或分支不存在，或私有仓库缺少 token）' : ''
    throw new Error(`查询提交失败：HTTP ${response.status}${hint}`)
  }
  const payload = await response.json()
  const id = repo.provider === 'github' ? payload?.sha : payload?.id
  if (typeof id === 'string' && id.length > 0) return id
  throw new Error(`查询提交失败：响应缺少 ${repo.provider === 'github' ? 'sha' : 'id'}`)
}

/**
 * Resolve one branch's commit through `git ls-remote`.
 *
 * The commits API answers a whole commit document per source; `ls-remote`
 * answers one line, which is the difference between a slow check and a fast one
 * on a throttled link, and it stays off the unauthenticated rate limit.
 *
 * @param {object} options - lookup options.
 * @param {object} options.repo - `parseRepoUrl` result.
 * @param {string} options.branch - branch name (tags are not handled here).
 * @param {string} [options.token] - access token.
 * @returns {Promise<string>} commit id of `refs/heads/<branch>`.
 */
export async function remoteShaViaGit({ repo, branch, token = '' } = {}) {
  if (typeof repo !== 'object' || repo === null) throw new Error('缺少仓库信息')
  if (typeof branch !== 'string' || branch.length === 0) throw new Error('缺少分支名')
  const out = await runGit(['ls-remote', cloneUrlOf(repo), `refs/heads/${branch}`], {
    env: gitEnv(token),
    timeoutMs: policy.checkTimeoutMs,
  })
  const line = out
    .split('\n')
    .map((value) => value.trim())
    .find((value) => value.length > 0)
  const sha = line === undefined ? '' : line.split(/\s+/)[0]
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`查询提交失败：远端没有分支 ${branch}`)
  return sha
}

/** Cached answer of {@link gitAvailable}; `undefined` until the first probe. */
let gitAvailableCache

/**
 * Whether a usable `git` binary is on PATH. Probed once per process: a missing
 * binary must cost one failed `spawn`, not one per source.
 *
 * @returns {Promise<boolean>} true when `git --version` succeeds.
 */
async function gitAvailable() {
  if (gitAvailableCache === undefined) {
    try {
      await execFileAsync(GIT_BINARY, ['--version'], { timeout: 10_000 })
      gitAvailableCache = true
    } catch {
      gitAvailableCache = false
    }
  }
  return gitAvailableCache
}

/**
 * Human-readable name of the git subcommand an argument list runs. Skips the
 * global options (`-c key=value`, `-C dir`) that precede it.
 * @param {string[]} args - git arguments.
 * @returns {string} subcommand name.
 */
function gitCommandLabel(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '-c' || arg === '-C') {
      index += 1
      continue
    }
    if (!arg.startsWith('-')) return arg
  }
  return args[0] ?? 'git'
}

/**
 * Run one git command.
 * @param {string[]} args - git arguments.
 * @param {{cwd?: string, env?: Record<string, string>, timeoutMs?: number}} [options] - process options.
 * @returns {Promise<string>} standard output.
 */
async function runGit(args, { cwd, env, timeoutMs } = {}) {
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : policy.downloadTimeoutMs
  const started = Date.now()
  try {
    const { stdout } = await execFileAsync(GIT_BINARY, args, {
      cwd,
      env,
      timeout: limit,
      maxBuffer: 16 * 1024 * 1024,
    })
    return stdout
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
    const detail = stderr.length > 0 ? stderr : error instanceof Error ? error.message : String(error)
    const killed = error?.killed === true || error?.signal !== undefined && error?.signal !== null
    const label = gitCommandLabel(args)
    if (killed) throw new Error(`git ${label} 超过 ${seconds(limit)} 被中止（已用 ${seconds(Date.now() - started)}）`)
    throw new Error(`git ${label} 失败：${detail.split('\n').slice(-3).join(' ')}`)
  }
}

/**
 * Clone URL for one repository. The token never travels in the URL, so it
 * cannot leak through `ps` or an error message.
 * @param {object} repo - `parseRepoUrl` result.
 * @returns {string} https clone URL.
 */
function cloneUrlOf(repo) {
  return viaMirror(`${repo.origin}/${repo.project}.git`)
}

/**
 * Environment for one git command: no interactive credential prompt, the token
 * handed over through `GIT_CONFIG_*` instead of argv, and the proxy the operator
 * configured (git reads these, `fetch` does not).
 * @param {string} token - access token.
 * @returns {NodeJS.ProcessEnv} child environment.
 */
function gitEnv(token) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  if (policy.proxy.length > 0) {
    for (const key of ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
      env[key] = policy.proxy
    }
  }
  if (typeof token === 'string' && token.length > 0) {
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'http.extraHeader'
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
  }
  return env
}

/**
 * Normalize a `subdir` / `subdirs` pair into the list of directories to check out.
 *
 * An empty list means "the whole tree": a source that names no sub-directory
 * installs everything, and an explicit `.` means the same thing.
 *
 * @param {string|string[]|undefined} value - one sub-directory or a list.
 * @returns {string[]} trimmed, de-duplicated directories (never empty strings).
 */
function wantedSubdirs(value) {
  const list = Array.isArray(value) ? value : value === undefined ? [] : [value]
  const out = []
  for (const item of list) {
    const dir = typeof item === 'string' ? item.trim().replace(/^\.\/+/, '') : ''
    if (dir.length === 0 || dir === '.') continue
    if (!out.includes(dir)) out.push(dir)
  }
  return out
}

/**
 * Move a finished clone into `tree/<project>` and read it back as files.
 *
 * @param {object} options - finishing options.
 * @param {string} options.cloneDir - the clone directory.
 * @param {string} options.extractDir - the tree directory the caller owns.
 * @param {string} options.project - `owner/repo`, for the top-level folder name.
 * @returns {Promise<{extractDir: string, sha: string, digest: string, files: number}>} tree location and identity.
 */
async function finishClone({ cloneDir, extractDir, project }) {
  const sha = (await runGit(['-C', cloneDir, 'rev-parse', 'HEAD'], { env: gitEnv('') })).trim()
  const target = join(extractDir, project.split('/').pop())
  await mkdir(extractDir, { recursive: true })
  await rename(cloneDir, target)
  await rm(join(target, '.git'), { recursive: true, force: true })
  const files = await readTree(target)
  return { extractDir, sha, digest: bundleDigest(files), files: files.length }
}

/**
 * Fetch one repository through a shallow, blob-less, sparse checkout.
 *
 * A source installs one directory, so only that directory's blobs are
 * downloaded: kilobytes instead of the multi-megabyte archive codeload serves
 * for every source of the same repo. Several directories of the same repo can be
 * checked out in one clone, which is what the batched update uses. The commit id
 * comes from the clone itself, so the commits API stays out of the update path.
 *
 * @param {object} options - clone options.
 * @param {object} options.repo - `parseRepoUrl` result.
 * @param {string} options.branch - branch or tag name.
 * @param {string} [options.subdir] - directory the source installs from.
 * @param {string[]} [options.subdirs] - several directories to check out at once.
 * @param {string} [options.token] - access token.
 * @param {string} options.workDir - temporary directory owned by the caller.
 * @returns {Promise<{extractDir: string, sha: string, digest: string, files: number}>} tree location and identity.
 */
export async function sparseCloneRepo({ repo, branch, subdir = '', subdirs, token = '', workDir, tolerantSubdirs = false } = {}) {
  if (typeof repo !== 'object' || repo === null) throw new Error('缺少仓库信息')
  if (typeof workDir !== 'string' || workDir.length === 0) throw new Error('缺少临时目录')
  if (typeof branch !== 'string' || branch.length === 0) throw new Error('缺少分支名')
  const wanted = wantedSubdirs(subdirs !== undefined ? subdirs : [subdir])
  const sparse = wanted.length > 0
  let missing = []
  const cloneDir = join(workDir, 'clone')
  const extractDir = join(workDir, 'tree')
  const env = gitEnv(token)
  // A stalled transfer must fail fast instead of burning the whole download
  // timeout; the floor is low enough that a throttled-but-moving link survives.
  const args = [
    '-c', `http.lowSpeedLimit=${LOW_SPEED_LIMIT}`,
    '-c', `http.lowSpeedTime=${LOW_SPEED_TIME}`,
    'clone', '--depth', '1', '--filter=blob:none', '--branch', branch, '--quiet',
  ]
  if (sparse) args.push('--sparse')
  args.push(cloneUrlOf(repo), cloneDir)
  await runGit(args, { cwd: workDir, env })
  if (sparse) {
    const checkout = ['-C', cloneDir, 'sparse-checkout', 'set']
    // Cone mode rejects `*?[]\` in a directory name unless the check is skipped,
    // and a repository may legitimately hold such a name.
    if (wanted.some((dir) => /[*?[\]\\]/.test(dir))) checkout.push('--skip-checks')
    checkout.push('--', ...wanted)
    await runGit(checkout, { env })
    // `sparse-checkout set` accepts a directory the commit does not have and
    // simply checks out nothing, which used to surface much later as a bare
    // ENOENT from the installer.
    missing = await assertSubdirs(cloneDir, wanted, branch, { tolerant: tolerantSubdirs })
  }
  const done = await finishClone({ cloneDir, extractDir, project: repo.project })
  return missing.length > 0 ? { ...done, missing } : done
}

/**
 * Fetch one repository with a plain shallow clone — no partial clone, no sparse
 * filter — as the second step of the download chain.
 *
 * This is the answer to "the sparse leg keeps failing": it uses the same git
 * transport, which on this network is five to ten times faster than the tarball
 * endpoint, and it materialises the whole tree, which the installer then narrows
 * to the source's sub-directory.
 *
 * @param {object} options - clone options.
 * @param {object} options.repo - `parseRepoUrl` result.
 * @param {string} options.branch - branch or tag name.
 * @param {string} [options.token] - access token.
 * @param {string} options.workDir - temporary directory owned by the caller.
 * @returns {Promise<{extractDir: string, sha: string, digest: string, files: number}>} tree location and identity.
 */
export async function fullCloneRepo({ repo, branch, token = '', workDir, subdirs, tolerantSubdirs = false } = {}) {
  if (typeof repo !== 'object' || repo === null) throw new Error('缺少仓库信息')
  if (typeof workDir !== 'string' || workDir.length === 0) throw new Error('缺少临时目录')
  if (typeof branch !== 'string' || branch.length === 0) throw new Error('缺少分支名')
  const cloneDir = join(workDir, 'clone')
  const extractDir = join(workDir, 'tree')
  const env = gitEnv(token)
  await runGit(
    [
      '-c', `http.lowSpeedLimit=${LOW_SPEED_LIMIT}`,
      '-c', `http.lowSpeedTime=${LOW_SPEED_TIME}`,
      'clone', '--depth', '1', '--branch', branch, '--quiet',
      cloneUrlOf(repo), cloneDir,
    ],
    { cwd: workDir, env },
  )
  const wanted = wantedSubdirs(subdirs)
  const missing = wanted.length > 0
    ? await assertSubdirs(cloneDir, wanted, branch, { tolerant: tolerantSubdirs })
    : []
  const done = await finishClone({ cloneDir, extractDir, project: repo.project })
  return missing.length > 0 ? { ...done, missing } : done
}

/**
 * Download and unpack one repository into a temporary directory.
 *
 * The chain is fixed and one-directional:
 *
 * 1. sparse checkout (one retry, because the failures are link jitter: HTTP 408
 *    from the server, a stalled transfer, a dead TCP connect);
 * 2. a plain shallow `git clone --depth 1` of the whole tree — same transport,
 *    no partial-clone machinery;
 * 3. the provider tarball, whose `codeload` endpoint is served by a different
 *    (and on this network much slower) route than `github.com` itself.
 *
 * Every stage is timed. A failure reports the whole chain, never just the last
 * timeout: a silent fallback was what made the original 45-second error
 * unreadable. When a GitLab instance refuses archives (406) the tree is rebuilt
 * through its API, so the install path downstream does not care which route
 * produced it.
 *
 * @param {object} options - download options.
 * @param {object} options.repo - `parseRepoUrl` result.
 * @param {string} options.branch - branch name.
 * @param {string} [options.subdir] - directory the source installs from.
 * @param {string[]} [options.subdirs] - several directories, fetched in one clone.
 * @param {string} [options.token] - access token.
 * @returns {Promise<{workDir: string, extractDir: string, sha: string, digest: string, files: number, sparse: boolean, via: string, trace: object}>} unpacked tree.
 */
export async function downloadRepo({ repo, branch, subdir = '', subdirs, token = '', tolerantSubdirs = false } = {}) {
  const workDir = await mkdtemp(join(tmpdir(), 'rp-git-'))
  const trace = createTrace()
  const wanted = wantedSubdirs(subdirs !== undefined ? subdirs : [subdir])
  const label = `${repo.project}@${branch}`
  const usableGit = repo.provider === 'github' && await gitAvailable()
  /** Drop whatever a failed attempt left behind before the next stage runs. */
  const reset = async () => {
    await rm(join(workDir, 'clone'), { recursive: true, force: true })
    await rm(join(workDir, 'tree'), { recursive: true, force: true })
  }
  const steps = []
  if (usableGit) {
    steps.push({
      label: '稀疏检出',
      run: async () => { await reset(); return sparseCloneRepo({ repo, branch, subdirs: wanted, token, workDir, tolerantSubdirs }) },
    })
    steps.push({
      label: '稀疏检出（重试）',
      delayMs: policy.retryDelayMs,
      run: async () => { await reset(); return sparseCloneRepo({ repo, branch, subdirs: wanted, token, workDir, tolerantSubdirs }) },
    })
    steps.push({
      label: '全量克隆',
      delayMs: 500,
      run: async () => { await reset(); return fullCloneRepo({ repo, branch, token, workDir, subdirs: wanted, tolerantSubdirs }) },
    })
  }
  steps.push({
    label: '整包下载',
    delayMs: usableGit ? 500 : 0,
    run: async () => {
      await reset()
      return downloadArchive({ repo, branch, token, workDir, subdirs: wanted, tolerantSubdirs })
    },
  })

  const failures = []
  for (const [index, step] of steps.entries()) {
    if (index > 0 && step.delayMs > 0) await sleep(step.delayMs)
    try {
      const tree = await trace.run(step.label, step.run)
      logLine('info', `${label} 经「${step.label}」完成（${seconds(trace.steps[trace.steps.length - 1].ms)}，${tree.files} 个文件）`)
      return { workDir, ...tree, sparse: step.label.startsWith('稀疏'), via: step.label, trace }
    } catch (error) {
      failures.push(error)
      logLine('warn', `${label}「${step.label}」失败：${error instanceof Error ? error.message : String(error)}`)
      // A wrong directory name cannot be fixed by trying another transport.
      if (error?.permanent === true) break
    }
  }
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
  const last = failures[failures.length - 1]
  const detail = typeof last?.message === 'string' ? last.message : String(last)
  // A permanent failure keeps its flag (and the offending directory) so the
  // batched update can drop exactly one source instead of the whole group.
  // The trace already quotes each stage's last lines, so a permanent failure
  // does not repeat them again.
  const error = last?.permanent === true
    ? permanentError(`下载失败：${trace.summary()}`)
    : new Error(`下载失败：${trace.summary()}${detail.length > 0 ? `（最后错误：${tailLines(detail)}）` : ''}`)
  if (typeof last?.subdir === 'string') error.subdir = last.subdir
  throw error
}

/**
 * Fetch one repository through the provider tarball endpoint.
 * @param {object} options - archive options.
 * @param {object} options.repo - `parseRepoUrl` result.
 * @param {string} options.branch - branch or tag name.
 * @param {string} [options.token] - access token.
 * @param {string} options.workDir - temporary directory owned by the caller.
 * @returns {Promise<{extractDir: string, sha: string, digest: string, files: number}>} tree location and identity.
 */
async function downloadArchive({ repo, branch, token = '', workDir, subdirs, tolerantSubdirs = false }) {
  const extractDir = join(workDir, 'tree')
  await mkdir(extractDir, { recursive: true })
  let files = []
  let archiveDigest = ''
  try {
    const archive = await fetchBuffer(archiveUrlOf(repo, branch), providerHeaders(repo.provider, token))
    const archivePath = join(workDir, 'repo.tar.gz')
    await writeFile(archivePath, archive)
    try {
      await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir], { timeout: policy.downloadTimeoutMs })
    } catch (error) {
      await rm(workDir, { recursive: true, force: true })
      throw new Error(`解包失败：${error instanceof Error ? error.message : String(error)}`)
    }
    archiveDigest = bundleDigest([{ path: 'archive.tar.gz', data: archive }])
  } catch (error) {
    if (!isArchiveBlocked(error) || repo.provider !== 'gitlab') throw error
    // Archives are disabled on this instance: rebuild the tree file by file.
    files = await readTreeViaApi(repo, branch, token)
    const top = join(extractDir, repo.project.split('/').pop())
    for (const file of files) {
      const relative = safeRelativePath(file.path)
      if (relative.length === 0) continue
      const target = join(top, relative)
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, file.data)
    }
    archiveDigest = bundleDigest(files)
  }
  const wanted = wantedSubdirs(subdirs)
  let missing = []
  if (wanted.length > 0) {
    const roots = await readdir(extractDir, { withFileTypes: true })
    const top = roots.find((entry) => entry.isDirectory())
    if (top !== undefined) {
      missing = await assertSubdirs(join(extractDir, top.name), wanted, branch, { tolerant: tolerantSubdirs })
    }
  }
  let sha = ''
  try {
    sha = await resolveRemoteSha({ repo, branch, token })
  } catch {
    // A missing commit API must not block an install; fall back to a content hash.
    sha = `archive:${createHash('sha256').update(archiveDigest).digest('hex').slice(0, 16)}`
  }
  return missing.length > 0
    ? { extractDir, sha, digest: archiveDigest, files: files.length, missing }
    : { extractDir, sha, digest: archiveDigest, files: files.length }
}

/** Read every file under one directory into a flat list. */
async function readTree(dir) {
  const out = []
  const walk = async (current, prefix) => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const full = join(current, entry.name)
      const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await walk(full, relative)
        continue
      }
      if (!entry.isFile()) continue
      out.push({ path: relative, data: await readFile(full) })
      if (out.length > MAX_ENTRIES) throw new Error('仓库文件过多')
    }
  }
  await walk(dir, '')
  return out
}

/**
 * Group a repository tree into skill bundles.
 *
 * A skill root is any directory that directly holds `SKILL.md`; every file
 * below it (`reference/`, `scripts/`, …) ships with the skill, relative to that
 * root. Nested roots are skipped: the inner skill owns its files.
 *
 * @param {Array<{path: string, data: Buffer|string}>} files - tree files with relative paths.
 * @returns {Array<{name: string, dir: string, files: Array<{path: string, data: Buffer|string}>}>} bundles.
 */
export function bundlesFromTree(files) {
  const list = Array.isArray(files) ? files.filter((file) => typeof file?.path === 'string') : []
  const skillRoots = []
  for (const file of list) {
    if (file.path.split('/').pop() !== 'SKILL.md') continue
    skillRoots.push(file.path.split('/').slice(0, -1).join('/'))
  }
  const bundles = []
  for (const dir of skillRoots) {
    const prefix = dir.length > 0 ? dir + '/' : ''
    // A nested skill root owns its own subtree; it never ships inside the parent.
    const nestedRoots = skillRoots.filter((other) => other !== dir && other.startsWith(prefix))
    const members = list
      .filter((file) => file.path.startsWith(prefix))
      .filter((file) => !nestedRoots.some((nested) => file.path.startsWith(nested + '/')))
      .map((file) => ({ path: file.path.slice(prefix.length), data: file.data }))
    if (members.length === 0) continue
    bundles.push({ name: dir.split('/').pop(), dir, files: members })
  }
  return bundles
}

/**
 * Install skills discovered in one extracted repository tree.
 * @returns {Promise<{installed: string[], failures: Array<{name: string, error: string}>, digests: Record<string, string>}>} result.
 */
async function installFromTree({ extractDir, subdir, overwrite, root, exclude = [] }) {
  const roots = await readdir(extractDir, { withFileTypes: true })
  const top = roots.find((entry) => entry.isDirectory())
  if (top === undefined) throw new Error('仓库归档为空')
  let base = join(extractDir, top.name)
  if (typeof subdir === 'string' && subdir.length > 0) {
    base = join(base, ...subdir.split('/').filter((part) => part.length > 0 && part !== '.' && part !== '..'))
  }
  let files
  try {
    files = await readTree(base)
  } catch (error) {
    // A source naming a directory the repository does not have is a typo in the
    // import form, not a download problem: name it instead of quoting ENOENT.
    if (error?.code === 'ENOENT') {
      throw new Error(`仓库中没有子目录 ${subdir.length > 0 ? subdir : '/'}`)
    }
    throw error
  }
  const allBundles = bundlesFromTree(files)
  if (allBundles.length === 0) throw new Error('仓库里没有包含 SKILL.md 的技能目录')
  // Names the user deleted are never written back: an update must not resurrect
  // what "删除" removed.
  const blocked = new Set(Array.isArray(exclude) ? exclude : [])
  const bundles = allBundles.filter((bundle) => !blocked.has(bundle.name))
  if (bundles.length === 0) return { installed: [], failures: [], digests: {}, excluded: allBundles.map((bundle) => bundle.name) }
  // When the pasted sub-directory IS the skill bundle, its `SKILL.md` sits at the
  // base and `bundlesFromTree` has no directory segment to name it after.
  const subdirName = base.split(/[\\/]/).filter((part) => part.length > 0).pop() ?? ''
  const installed = []
  const failures = []
  const digests = {}
  for (const bundle of bundles) {
    try {
      const skill = await installSkillBundle({
        name: bundle.name,
        files: bundle.files,
        overwrite,
        root,
        defaultName: bundle.name.length > 0 ? '' : subdirName,
      })
      installed.push(skill.name)
      digests[skill.name] = skill.digest
    } catch (error) {
      // A name clash with an existing skill must never be silent.
      failures.push(failureOf(bundle.name, error))
    }
  }
  if (installed.length === 0) throw new Error(`技能安装失败：${failures.map((failure) => `${failure.name}: ${failure.error}`).join('; ')}`)
  return { installed, failures, digests }
}

/**
 * Install skills from a Git repository.
 * @param {object} options - import options.
 * @param {string} options.url - repository URL.
 * @param {string} [options.branch] - branch name.
 * @param {string} [options.subdir] - subdirectory holding the skills.
 * @param {string} [options.token] - access token (stored by the caller, never here).
 * @param {string} [options.label] - display label.
 * @param {boolean} [options.overwrite] - replace existing skills.
 * @param {string} [options.root] - library root override.
 * @returns {Promise<{source: object, installed: string[], failures: Array<{name: string, error: string}>, digests: Record<string, string>}>} installation result.
 */
export async function installFromGit({ url, branch, subdir, token = '', label, provider = 'auto', overwrite = false, root } = {}) {
  const repo = parseRepoUrl(url, { provider })
  // A pasted browser URL already names its branch and folder; use those when the
  // caller left the fields alone.
  const wantedBranch = typeof branch === 'string' && branch.trim().length > 0 ? branch.trim() : repo.branchHint || 'main'
  const wantedSubdir = typeof subdir === 'string' && subdir.length > 0 ? subdir : repo.subdirHint
  const { workDir, extractDir, sha, digest } = await downloadRepo({ repo, branch: wantedBranch, subdir: wantedSubdir, token })
  try {
    const { installed, failures, digests } = await installFromTree({ extractDir, subdir: wantedSubdir, overwrite, root })
    const now = new Date().toISOString()
    return {
      installed,
      failures,
      digests,
      source: {
        id: newId('src'),
        kind: 'git',
        label: typeof label === 'string' && label.trim().length > 0 ? label.trim() : `${repo.project}@${wantedBranch}`,
        url: String(url).trim(),
        provider: repo.provider,
        host: repo.hostLabel,
        project: repo.project,
        branch: wantedBranch,
        subdir: typeof wantedSubdir === 'string' ? wantedSubdir : '',
        sha,
        digest,
        skills: installed,
        createdAt: now,
        updatedAt: now,
      },
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

/**
 * Re-fetch one Git source and replace the skills it installed.
 * @param {object} options - update options.
 * @param {object} options.source - stored source record.
 * @param {string} [options.token] - access token.
 * @param {string} [options.root] - library root override.
 * @returns {Promise<{source: object, installed: string[], failures: Array<{name: string, error: string}>, digests: Record<string, string>, changed: boolean}>} update result.
 */
export async function updateGitSource({ source, token = '', root, exclude, force = false } = {}) {
  if (source?.kind !== 'git') throw new Error('只有 Git 来源可以更新')
  const repo = parseRepoUrl(source.url)
  const branch = source.branch ?? 'main'
  const blocked = Array.isArray(exclude) ? exclude : Array.isArray(source.excluded) ? source.excluded : []
  // One `ls-remote` line answers "unchanged" before any download starts. The
  // download path used to fetch first and compare afterwards, which spent a full
  // clone on a source that had not moved.
  if (!force && repo.provider === 'github') {
    try {
      const remote = await remoteShaViaGit({ repo, branch, token })
      if (typeof source.sha === 'string' && source.sha === remote) {
        logLine('info', `${source.label ?? source.id} 未变化（${remote.slice(0, 8)}），跳过下载`)
        return { changed: false, source: { ...source, sha: remote }, installed: [], failures: [], digests: {} }
      }
    } catch {
      // Unresolved remote (tag, blocked ls-remote, link down): the download below
      // decides, and reports the real reason when it fails too.
    }
  }
  const { workDir, extractDir, sha, digest, via } = await downloadRepo({ repo, branch, subdir: source.subdir ?? '', token })
  try {
    // `force` reinstalls even when the commit is unchanged: that is what
    // "恢复已排除" needs, since nothing upstream moved.
    if (!force && typeof source.sha === 'string' && source.sha.length > 0 && source.sha === sha) {
      return { changed: false, via, source: { ...source, sha, digest }, installed: [], failures: [], digests: {} }
    }
    const updated = await installSourceFromTree({ source, extractDir, sha, digest, blocked, root })
    return { via, ...updated }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

/**
 * Install one source from an already extracted repository tree.
 *
 * Split out of {@link updateGitSource} so the batched update can download a
 * repository once and then install several of its sub-directories from the same
 * tree.
 *
 * @param {object} options - install options.
 * @param {object} options.source - stored source record.
 * @param {string} options.extractDir - extracted tree directory.
 * @param {string} options.sha - commit id the tree came from.
 * @param {string} options.digest - digest recorded for the source.
 * @param {string[]} options.blocked - skill names the user deleted.
 * @param {string} [options.root] - library root override.
 * @returns {Promise<object>} the update result, without the work directory.
 */
export async function installSourceFromTree({ source, extractDir, sha, digest, blocked = [], root }) {
  const subdir = source.subdir ?? ''
  const wanted = wantedSubdirs([subdir])
  // The single top-level directory is whatever the tree produced: an archive
  // unpacks as `<project>-<branch>`, a clone as `<project>`. Reading it back
  // instead of recomputing the name keeps both routes on the same code path.
  const roots = await readdir(extractDir, { withFileTypes: true })
  const top = roots.find((entry) => entry.isDirectory())
  if (top === undefined) throw new Error('仓库归档为空')
  const base = join(extractDir, top.name)
  const target = wanted.length > 0 ? join(base, ...wanted[0].split('/')) : base
  try {
    await stat(target)
  } catch {
    throw new Error(`子目录 ${subdir.length > 0 ? subdir : '/'} 在 ${source.branch ?? 'main'} 上不存在`)
  }
  // Each source tracks the digest of its own sub-directory: several sources of
  // one repository share a commit but not a content hash.
  let ownDigest = digest
  try {
    ownDigest = bundleDigest(await readTree(target))
  } catch {
    ownDigest = digest
  }
  const { installed, failures, digests } = await installFromTree({
    extractDir,
    subdir,
    overwrite: true,
    root,
    exclude: blocked,
  })
  const now = new Date().toISOString()
  // Skills that disappeared upstream must not linger in the pool.
  const previous = Array.isArray(source.skills) ? source.skills : []
  const gone = previous.filter((name) => !installed.includes(name))
  const libraryRoot = typeof root === 'string' && root.length > 0 ? root : librarySkillsRoot()
  for (const name of gone) {
    const safe = slugify(name)
    if (safe.length > 0) await rm(join(libraryRoot, safe), { recursive: true, force: true })
  }
  return {
    changed: true,
    installed,
    failures,
    digests,
    removed: gone,
    sha,
    source: { ...source, sha, digest: ownDigest, skills: installed, updatedAt: now },
  }
}

/**
 * Group Git sources by repository and branch.
 *
 * One group is one clone: the sources of a group may install different
 * sub-directories, but they share a provider, a project and a branch. A source
 * that cannot be parsed is rejected instead of failing the whole run.
 *
 * @param {object[]} sources - stored source records.
 * @returns {{groups: Array<{key: string, repo: object, branch: string, sources: object[]}>, rejected: Array<{source: object, error: string}>}} grouping result.
 */
export function groupGitSources(sources = []) {
  const groups = new Map()
  const rejected = []
  for (const source of Array.isArray(sources) ? sources : []) {
    if (source?.kind !== 'git') {
      rejected.push({ source, error: '只有 Git 来源可以更新' })
      continue
    }
    let repo
    try {
      repo = parseRepoUrl(source.url)
    } catch (error) {
      rejected.push({ source, error: error instanceof Error ? error.message : String(error) })
      continue
    }
    const branch = source.branch ?? 'main'
    const key = [repo.provider, repo.project, branch].join('\u0000')
    if (!groups.has(key)) groups.set(key, { key, repo, branch, sources: [] })
    groups.get(key).sources.push(source)
  }
  return { groups: [...groups.values()], rejected }
}

/**
 * Update several Git sources, cloning each repository at most once.
 *
 * Sources that point at the same `provider + project + branch` are one group:
 * their sub-directories are checked out in a single clone and then installed one
 * source at a time. A group whose stored commit ids all match the remote skips
 * the download entirely.
 *
 * Each source is reported as soon as it is done (through `onResult`), never as
 * one batch, because a slow link makes the whole run take minutes. A failure is
 * per source: a missing sub-directory must not roll back its siblings.
 *
 * @param {object} options - batch options.
 * @param {object[]} options.sources - stored Git source records.
 * @param {Map<string,string>} [options.tokens] - access token per source id.
 * @param {boolean} [options.force] - reinstall even when the commit is unchanged.
 * @param {string} [options.root] - library root override.
 * @param {Function} [options.onResult] - called with each source result as it lands.
 * @returns {Promise<Array<object>>} one result per source, in completion order.
 */
export async function updateGitSources({ sources = [], tokens = new Map(), force = false, root, onResult } = {}) {
  const tokenOf = (source) => (tokens instanceof Map ? tokens.get(source.id) ?? '' : tokens?.[source.id] ?? '')
  const { groups, rejected } = groupGitSources(sources)
  const rows = []
  const emit = async (row) => {
    rows.push(row)
    if (typeof onResult === 'function') await onResult(row)
  }
  for (const { source, error } of rejected) {
    await emit({ id: source?.id ?? '', changed: false, installed: [], failures: [], error })
  }
  for (const group of groups) {
    let groupRows
    try {
      groupRows = await updateGitGroup({ ...group, tokenOf, force, root })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      groupRows = group.sources.map((source) => ({
        id: source.id,
        changed: false,
        installed: [],
        failures: [],
        error: detail,
      }))
    }
    for (const row of groupRows) await emit(row)
  }
  return rows
}

/**
 * Update the sources that share one repository and branch.
 * @param {object} options - group options.
 * @returns {Promise<Array<object>>} one result per source.
 */
async function updateGitGroup({ repo, branch, sources, tokenOf, force, root }) {
  const label = `${repo.project}@${branch}`
  const token = sources.map((source) => tokenOf(source)).find((value) => value.length > 0) ?? ''
  // One lookup answers the whole group: every source here shares the branch head.
  let remote = ''
  if (!force) {
    try {
      remote = await resolveRemoteSha({ repo, branch, token })
    } catch {
      remote = ''
    }
  }
  const pending = []
  const rows = []
  for (const source of sources) {
    if (remote.length > 0 && typeof source.sha === 'string' && source.sha === remote) {
      rows.push({ id: source.id, changed: false, installed: [], failures: [], source: { ...source, sha: remote } })
      continue
    }
    pending.push(source)
  }
  if (pending.length === 0) return rows

  // A directory the repository does not have is dropped from the batch instead
  // of failing it: one typo must not cost its siblings their update, and asking
  // the download to report it keeps the cost at one clone.
  const subdirs = pending.map((source) => source.subdir ?? '')
  const tree = await downloadRepo({ repo, branch, subdirs, token, tolerantSubdirs: true })
  const missing = new Set(Array.isArray(tree.missing) ? tree.missing : [])
  const { workDir, extractDir, sha, digest, via, trace } = tree
  const remaining = pending.filter((source) => !missing.has(wantedSubdirs([source.subdir ?? ''])[0]))
  for (const source of pending) {
    if (!remaining.includes(source)) {
      rows.push({
        id: source.id,
        changed: false,
        installed: [],
        failures: [],
        error: `子目录 ${wantedSubdirs([source.subdir ?? ''])[0]} 在 ${branch} 上不存在`,
      })
    }
  }
  try {
    logLine('info', `${label} 一次克隆安装 ${remaining.length} 个来源（${via}，${seconds(trace.steps[trace.steps.length - 1].ms)}）`)
    for (const source of remaining) {
      const blocked = Array.isArray(source.excluded) ? source.excluded : []
      try {
        const updated = await installSourceFromTree({ source, extractDir, sha, digest, blocked, root })
        rows.push({ id: source.id, via, ...updated })
      } catch (error) {
        rows.push({
          id: source.id,
          changed: false,
          installed: [],
          failures: [],
          via,
          error: `${source.subdir ?? '/'}：${error instanceof Error ? error.message : String(error)}`,
        })
      }
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
  return rows
}

/**
 * Check one Git source for an upstream change without downloading it.
 * @param {{source: object, token?: string}} options - check options.
 * @returns {Promise<{id: string, label: string, status: 'up-to-date'|'update-available', current: string, remote: string}>} check result.
 */
export async function checkGitSource({ source, token = '' } = {}) {
  if (source?.kind !== 'git') throw new Error('只有 Git 来源可以检查更新')
  const repo = parseRepoUrl(source.url)
  const current = typeof source.sha === 'string' ? source.sha : ''
  const branch = source.branch ?? 'main'
  let remote
  try {
    remote = await resolveRemoteSha({ repo, branch, token })
  } catch (error) {
    // The install recorded an archive-based identity when the commits API was
    // unavailable (no token, rate limit, GitLab without a readable commit).
    // Compare like with like rather than reporting a permanent error.
    if (!current.startsWith('archive:')) throw error
    const archive = await fetchBuffer(archiveUrlOf(repo, branch), providerHeaders(repo.provider, token))
    remote = `archive:${createHash('sha256').update(archive).digest('hex').slice(0, 16)}`
  }
  const changed = current.length === 0 || current !== remote
  return {
    id: source.id,
    label: typeof source.label === 'string' ? source.label : source.url,
    status: changed ? 'update-available' : 'up-to-date',
    current,
    remote,
  }
}

/**
 * Delete the skill directories one source installed, skipping shared names.
 * @param {{source: object, root?: string, skipSkills?: string[]}} options - removal options.
 * @returns {Promise<{removed: string[], skipped: string[]}>} removal outcome.
 */
export async function removeSourceSkills({ source, root, skipSkills = [] } = {}) {
  const base = typeof root === 'string' && root.length > 0 ? root : librarySkillsRoot()
  const skip = new Set((Array.isArray(skipSkills) ? skipSkills : []).map((name) => slugify(name)).filter((name) => name.length > 0))
  const removed = []
  const skipped = []
  for (const name of Array.isArray(source?.skills) ? source.skills : []) {
    const safe = slugify(name)
    if (safe.length === 0) continue
    if (skip.has(safe)) {
      skipped.push(safe)
      continue
    }
    const dir = join(base, safe)
    try {
      await stat(dir)
    } catch {
      continue
    }
    await rm(dir, { recursive: true, force: true })
    removed.push(safe)
  }
  return { removed, skipped }
}

/**
 * Read every skill currently on disk in the library.
 *
 * The registry cannot answer this: the library provider is registered per
 * Agent, so a global catalog read legitimately returns nothing. The panel needs
 * the on-disk truth instead, which is what this returns.
 *
 * @param {{root?: string}} [options] - listing options.
 * @returns {Promise<Array<{name: string, description: string, path: string, dir: string, modelInvocable: boolean, userInvocable: boolean, digest: string, whenToUse?: string}>>} skills sorted by name.
 */
export async function listLibrarySkills({ root } = {}) {
  const base = typeof root === 'string' && root.length > 0 ? root : librarySkillsRoot()
  let entries
  try {
    entries = await readdir(base, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dir = join(base, entry.name)
    const file = join(dir, 'SKILL.md')
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue
    }
    const parsed = parseSkillDocument(text)
    const declared = typeof parsed.meta.name === 'string' ? parsed.meta.name.trim() : ''
    const name = /^[a-z0-9]+(-[a-z0-9]+)*$/.test(declared) ? declared : /^[a-z0-9]+(-[a-z0-9]+)*$/.test(entry.name) ? entry.name : ''
    if (name.length === 0) continue
    const description = typeof parsed.meta.description === 'string' ? parsed.meta.description.trim() : ''
    const whenToUse = typeof parsed.meta.whenToUse === 'string' ? parsed.meta.whenToUse.trim() : ''
    out.push({
      name,
      description,
      ...(whenToUse.length > 0 ? { whenToUse } : {}),
      path: file,
      dir,
      modelInvocable: parsed.meta['disable-model-invocation'] !== 'true',
      userInvocable: parsed.meta['user-invocable'] !== 'false',
      digest: bundleDigest([{ path: 'SKILL.md', data: text }]),
    })
  }
  out.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return out
}

/**
 * Delete one skill directory from the library.
 * @param {{root?: string, name: string}} options - removal options.
 * @returns {Promise<boolean>} whether a directory was removed.
 */
export async function removeSkillDir({ root, name } = {}) {
  const base = typeof root === 'string' && root.length > 0 ? root : librarySkillsRoot()
  const safe = slugify(name)
  if (safe.length === 0) return false
  const dir = join(base, safe)
  try {
    await stat(dir)
  } catch {
    return false
  }
  await rm(dir, { recursive: true, force: true })
  return true
}

/** Copy one directory tree (used by tests and future local-source support). */
export async function copyTree(from, to) {
  await mkdir(to, { recursive: true })
  await cp(from, to, { recursive: true })
}
