/**
 * Outbound proxy support for skill downloads.
 *
 * Git subprocesses honour `http_proxy` / `https_proxy` / `all_proxy` on their
 * own, but Node's `fetch` does not read those variables. This module provides
 * the matching HTTP(S) transport so a proxy configured in the panel reaches
 * both clone and archive/API requests, without adding a dependency:
 *
 * - `http://` / `https://` proxies use an HTTP CONNECT tunnel (TLS to the proxy
 *   itself when its scheme is `https://`);
 * - `socks5://`, `socks5h://` and `socks://` proxies use a SOCKS5 handshake
 *   (no-auth or username/password, remote hostname resolution);
 * - HTTPS targets are wrapped in TLS inside the tunnel and verified normally.
 *
 * The public helpers are deliberately small: `parseProxyUrl` validates the
 * operator's input, `proxyFetch` returns the small Response face the library
 * already uses (`ok`/`status`/`json`/`text`/`arrayBuffer`), and
 * `testProxyConnection` probes GitHub through a candidate proxy without
 * touching the process-wide policy.
 *
 * @module dsh-skill-pool/proxy
 */

import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'

/** Default probe endpoint for the panel's connectivity test. */
export const DEFAULT_PROXY_TEST_TARGET = 'https://api.github.com/zen'

/** Hard cap for a proxy handshake response header. */
const MAX_HANDSHAKE_BYTES = 16 * 1024
/** Hard cap for a proxied response body; matches the archive cap plus headroom. */
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024
/** Default connectivity-test deadline. */
const DEFAULT_TEST_TIMEOUT_MS = 10_000
/** One DNS label: letters, digits, inner hyphens, at most 63 characters. */
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** Proxy URL schemes accepted in the settings field. */
const PROXY_SCHEMES = new Set(['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'])

/** Hostname without IPv6 brackets, suitable for net/tls. */
function bareHost(hostname) {
  return String(hostname).replace(/^\[|\]$/g, '')
}

/** Host formatted for an authority (`host:port`), bracketing IPv6. */
function authorityHost(host) {
  return host.includes(':') ? `[${host}]` : host
}

/**
 * Parse and validate one proxy URL.
 *
 * A bare `host:port` is treated as HTTP; an `HTTP_PROXY=` style environment
 * assignment is accepted as a convenience so pasting it works. Blank input
 * returns null (direct connection).
 *
 * @param {unknown} value - proxy text from the settings field or config.
 * @returns {{normalized: string, url: URL, protocol: string, kind: 'http'|'https'|'socks5', host: string, port: number, username: string, password: string, display: string}|null} parsed proxy.
 * @throws {Error} when the address is non-empty but unusable.
 */
export function parseProxyUrl(value) {
  let text = typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim()
  if (text.length === 0) return null
  // Convenience: accept `HTTP_PROXY=http://...` / `HTTPS_PROXY=...` / `ALL_PROXY=...`.
  text = text.replace(/^(?:export\s+)?(?:https?_proxy|all_proxy)\s*=\s*/i, '').trim()
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim()
  }
  if (text.length === 0) return null
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`

  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error('代理地址格式无效，应为 http://主机:端口 或 socks5://主机:端口')
  }
  const protocol = url.protocol.toLowerCase()
  if (!PROXY_SCHEMES.has(protocol)) {
    throw new Error('代理地址只支持 http://、https://、socks5://（或 socks5h://）')
  }
  const host = bareHost(url.hostname)
  if (host.length === 0) throw new Error('代理地址缺少主机名')
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('代理地址不能包含路径、查询参数或片段')
  }
  if (url.username.length > 255 || url.password.length > 255) {
    throw new Error('代理用户名或密码过长')
  }
  let username = ''
  let password = ''
  if (url.username.length > 0 || url.password.length > 0) {
    try {
      username = decodeURIComponent(url.username)
      password = decodeURIComponent(url.password)
    } catch {
      throw new Error('代理地址中的用户名或密码编码无效')
    }
  }
  const kind = protocol === 'https:' ? 'https' : protocol === 'http:' ? 'http' : 'socks5'
  const port = url.port.length > 0 ? Number(url.port) : kind === 'https' ? 443 : kind === 'http' ? 80 : 1080
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口无效')

  // `socks://` is a common shorthand; normalise it for the host config too.
  if (url.protocol === 'socks:') url.protocol = 'socks5:'
  const normalized = url.href.endsWith('/') && url.pathname === '/' ? url.href.slice(0, -1) : url.href
  return {
    normalized,
    url,
    protocol: url.protocol,
    kind,
    host,
    port,
    username,
    password,
    display: `${url.protocol}//${authorityHost(host)}:${port}`,
  }
}

/**
 * Lenient form used by the state store: an unusable stored value is treated as
 * "direct" instead of turning a corrupt settings field into an unreadable doc.
 *
 * @param {unknown} value - candidate proxy text.
 * @returns {string} normalized URL, or ''.
 */
export function cleanProxyUrl(value) {
  try {
    return parseProxyUrl(value)?.normalized ?? ''
  } catch {
    return ''
  }
}

/** Strict form used at API boundaries: throws a user-facing message. */
export function validateProxyUrl(value) {
  const parsed = parseProxyUrl(value)
  if (parsed === null) throw new Error('请填写代理地址，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080')
  return parsed
}

/**
 * Parse and normalize one proxy domain entry.
 *
 * Only a bare hostname (`github.com`) or a leading wildcard (`*.github.com`)
 * is accepted: scheme, port, path, query and credentials are rejected because
 * the download proxy is selected by hostname and the proxy URL carries its own
 * port and credentials. Matching is case-insensitive, so the result is
 * lower-cased.
 *
 * @param {unknown} value - one line from the domain list.
 * @returns {string} normalized hostname or wildcard pattern.
 * @throws {Error} when the entry is not a usable hostname/pattern.
 */
export function parseProxyDomain(value) {
  if (typeof value !== 'string') throw new Error('域名条目必须是字符串')
  const original = value.trim()
  if (original.length === 0) throw new Error('域名条目不能为空')
  let text = original.toLowerCase()
  let wildcard = false
  if (text.startsWith('*.')) {
    wildcard = true
    text = text.slice(2)
  }
  if (text.length === 0) throw new Error(`域名格式无效：${original}（通配符后面缺少域名）`)
  if (text.includes('*')) {
    throw new Error(`域名格式无效：${original}（通配符只能写成 *.domain 形式）`)
  }
  if (/[/:?#@\s]/.test(text)) {
    throw new Error(`域名格式无效：${original}（只填写主机名或 *.domain，不要带协议、端口或路径）`)
  }
  if (text.length > 253) throw new Error(`域名过长：${original}`)
  for (const label of text.split('.')) {
    if (!DOMAIN_LABEL_RE.test(label)) throw new Error(`域名格式无效：${original}`)
  }
  return wildcard ? `*.${text}` : text
}

/**
 * Parse a multiline domain list (or an array of entries), dropping blanks and
 * duplicates while preserving order.
 *
 * @param {string|string[]|undefined|null} value - textarea text or stored array.
 * @returns {string[]} canonical entries; empty when no domain is configured.
 * @throws {Error} when any non-blank entry is invalid.
 */
export function parseProxyDomains(value) {
  if (value === undefined || value === null) return []
  let lines
  if (typeof value === 'string') lines = value.split(/\r?\n/)
  else if (Array.isArray(value)) lines = value.map((entry) => (typeof entry === 'string' ? entry : String(entry)))
  else throw new Error('域名列表必须是字符串或字符串数组')
  const seen = new Set()
  const result = []
  for (const raw of lines) {
    const line = raw.trim()
    if (line.length === 0) continue
    const normalized = parseProxyDomain(line)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}

/** Strict canonical multiline form used at API boundaries. */
export function formatProxyDomains(value) {
  return parseProxyDomains(value).join('\n')
}

/** Lenient canonical form used when normalizing a stored document. */
export function cleanProxyDomains(value) {
  try {
    return formatProxyDomains(value)
  } catch {
    return ''
  }
}

/** Split a stored domain string/array into lowercase patterns for matching. */
function domainPatterns(domains) {
  if (Array.isArray(domains)) return domains.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean)
  if (typeof domains === 'string') {
    return domains
      .split(/\r?\n/)
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean)
  }
  return []
}

/**
 * Return the most specific domain pattern matching a target hostname, or null.
 *
 * Exact entries match only themselves. A `*.domain` pattern matches any depth
 * of subdomain (`a.b.domain`, `a.domain`) but not the apex `domain` itself;
 * when both an exact entry and a wildcard match in a future per-rule setup, the
 * exact entry wins, then the longest suffix.
 *
 * @param {string} host - target hostname (port already removed by URL.hostname).
 * @param {string|string[]} domains - configured domain entries.
 * @returns {string|null} matching pattern.
 */
export function proxyDomainForHost(host, domains) {
  let target = String(host ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (target.startsWith('[') && target.endsWith(']')) target = target.slice(1, -1)
  if (target.length === 0) return null
  let best = null
  let bestScore = -1
  for (const pattern of domainPatterns(domains)) {
    let score = -1
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2)
      if (target.length > base.length + 1 && target.endsWith(`.${base}`)) score = base.length
    } else if (target === pattern) {
      // Exact matches outrank wildcards regardless of label length.
      score = pattern.length + 1_000
    }
    if (score >= 0 && score > bestScore) {
      best = pattern
      bestScore = score
    }
  }
  return best
}

/** Whether a target hostname is covered by the configured domain list. */
export function shouldProxyHost(host, domains) {
  return proxyDomainForHost(host, domains) !== null
}

/** An error that preserves the caller's abort reason. */
function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('请求已取消')
  error.name = 'AbortError'
  return error
}

/**
 * Combine an external signal with an optional ms deadline.
 * @param {AbortSignal|undefined} signal - caller signal.
 * @param {number|undefined} timeoutMs - deadline in ms.
 * @returns {{signal: AbortSignal|undefined, cleanup: Function}} combined signal and cleanup.
 */
function combineSignal(signal, timeoutMs) {
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
  if (signal === undefined && !hasTimeout) return { signal: undefined, cleanup: () => {} }
  const controller = new AbortController()
  let timer = null
  if (hasTimeout) {
    timer = setTimeout(() => controller.abort(new Error(`请求超时（${Math.round(timeoutMs)} ms）`)), timeoutMs)
    timer.unref?.()
  }
  let onAbort = null
  if (signal !== undefined) {
    if (signal.aborted) {
      controller.abort(signal.reason)
    } else {
      onAbort = () => controller.abort(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    }
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer !== null) clearTimeout(timer)
      if (signal !== undefined && onAbort !== null) signal.removeEventListener('abort', onAbort)
    },
  }
}

/** Friendly text for a failed TCP/TLS connection to a proxy. */
function connectError(error, parsed) {
  if (error?.code === 'ECONNREFUSED') return new Error(`无法连接代理 ${parsed.display}：连接被拒绝`)
  if (error?.code === 'ECONNRESET') return new Error(`代理 ${parsed.display} 重置了连接`)
  if (error?.code === 'ENOTFOUND' || error?.code === 'EAI_AGAIN') {
    return new Error(`无法解析代理主机 ${parsed.host}`)
  }
  if (error?.code === 'ETIMEDOUT') return new Error(`连接代理 ${parsed.display} 超时`)
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(`连接代理 ${parsed.display} 失败：${detail}`)
}

/** Connect to the proxy itself (TLS when the proxy URL is https://). */
function openProxyConnection(parsed, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    const useTls = parsed.kind === 'https'
    const socket = useTls
      ? tls.connect({
          host: parsed.host,
          port: parsed.port,
          servername: net.isIP(parsed.host) === 0 ? parsed.host : undefined,
          ALPNProtocols: ['http/1.1'],
          rejectUnauthorized: true,
        })
      : net.connect({ host: parsed.host, port: parsed.port })
    const readyEvent = useTls ? 'secureConnect' : 'connect'

    const cleanup = () => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      socket.removeListener(readyEvent, onReady)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const onReady = () => finish(resolve, socket)
    const onError = (error) => {
      if (settled) return
      socket.destroy()
      finish(reject, connectError(error, parsed))
    }
    const onClose = () => {
      if (settled) return
      finish(reject, new Error(`连接代理 ${parsed.display} 失败：连接已关闭`))
    }
    const onAbort = () => {
      if (settled) return
      socket.destroy()
      finish(reject, abortError(signal))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.once(readyEvent, onReady)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

/**
 * Buffered reader for a proxy handshake.
 *
 * Uses paused-mode `readable`/`read()` so leftover bytes can be unshifted back
 * onto the socket before the HTTP request takes over. Any server bytes not
 * consumed by the handshake are preserved for the request.
 */
function handshakeReader(socket) {
  let buffered = Buffer.alloc(0)
  let ended = false
  let failure = null
  const waiters = new Set()

  const wakeAll = () => {
    for (const wake of [...waiters]) wake()
  }
  const onReadable = () => {
    let chunk
    while ((chunk = socket.read()) !== null) {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
    }
    wakeAll()
  }
  const onEnd = () => {
    ended = true
    wakeAll()
  }
  const onError = (error) => {
    failure = error
    wakeAll()
  }
  socket.on('readable', onReadable)
  socket.on('end', onEnd)
  socket.on('close', onEnd)
  socket.on('error', onError)

  const wait = (signal) =>
    new Promise((resolve, reject) => {
      if (failure !== null) return reject(failure)
      if (ended) return reject(new Error('代理在握手完成前关闭了连接'))
      if (buffered.length > 0) return resolve()
      if (signal?.aborted) return reject(abortError(signal))
      let done = false
      const wake = () => {
        if (done) return
        done = true
        waiters.delete(wake)
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => {
        if (done) return
        done = true
        waiters.delete(wake)
        reject(abortError(signal))
      }
      waiters.add(wake)
      signal?.addEventListener('abort', onAbort, { once: true })
    })

  async function readExact(length, signal) {
    while (buffered.length < length) await wait(signal)
    const out = Buffer.from(buffered.subarray(0, length))
    buffered = buffered.subarray(length)
    return out
  }

  async function readUntil(delimiter, maxBytes, signal) {
    for (;;) {
      const index = buffered.indexOf(delimiter)
      if (index !== -1) {
        const out = Buffer.from(buffered.subarray(0, index + delimiter.length))
        buffered = buffered.subarray(index + delimiter.length)
        return out
      }
      if (buffered.length > maxBytes) throw new Error('代理响应头过长')
      await wait(signal)
    }
  }

  function release() {
    socket.removeListener('readable', onReadable)
    socket.removeListener('end', onEnd)
    socket.removeListener('close', onEnd)
    socket.removeListener('error', onError)
    socket.pause()
    if (buffered.length > 0) socket.unshift(buffered)
  }

  return { readExact, readUntil, release }
}

/** Tunnel through an HTTP(S) proxy with CONNECT. */
async function httpConnectTunnel(parsed, targetHost, targetPort, signal) {
  const socket = await openProxyConnection(parsed, signal)
  const reader = handshakeReader(socket)
  try {
    const authority = `${authorityHost(targetHost)}:${targetPort}`
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: keep-alive',
      'User-Agent: dsh-skill-pool',
    ]
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      const token = Buffer.from(`${parsed.username}:${parsed.password}`, 'utf8').toString('base64')
      lines.push(`Proxy-Authorization: Basic ${token}`)
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    const head = await reader.readUntil(Buffer.from('\r\n\r\n'), MAX_HANDSHAKE_BYTES, signal)
    const boundary = head.indexOf(Buffer.from('\r\n\r\n'))
    const text = (boundary === -1 ? head : head.subarray(0, boundary)).toString('latin1')
    const statusLine = text.split('\r\n')[0] ?? ''
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(statusLine.trim())
    if (match === null) throw new Error(`代理返回了无法解析的响应：${statusLine.slice(0, 80)}`)
    const status = Number(match[1])
    if (status < 200 || status >= 300) {
      if (status === 407) throw new Error('代理需要认证（HTTP 407），请检查用户名和密码')
      throw new Error(`代理 CONNECT 失败：HTTP ${status}`)
    }
  } catch (error) {
    socket.destroy()
    throw error
  }
  reader.release()
  return socket
}

/** Convert an IPv6 literal into its 16-byte form for SOCKS5. */
function ipv6Bytes(host) {
  const parts = host.split('::')
  if (parts.length > 2) throw new Error('IPv6 地址无效')
  const head = parts[0].length > 0 ? parts[0].split(':') : []
  const tail = parts.length === 2 && parts[1].length > 0 ? parts[1].split(':') : []
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0) throw new Error('IPv6 地址无效')
  const groups = [...head, ...Array(fill).fill('0'), ...tail]
  if (groups.length !== 8) throw new Error('IPv6 地址无效')
  const out = Buffer.alloc(16)
  groups.forEach((group, index) => {
    const value = Number.parseInt(group, 16)
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new Error('IPv6 地址无效')
    out.writeUInt16BE(value, index * 2)
  })
  return out
}

/** Tunnel through a SOCKS5 proxy. */
async function socks5Tunnel(parsed, targetHost, targetPort, signal) {
  const socket = await openProxyConnection(parsed, signal)
  const reader = handshakeReader(socket)
  try {
    const hasAuth = parsed.username.length > 0 || parsed.password.length > 0
    const methods = hasAuth ? [0x00, 0x02] : [0x00]
    socket.write(Buffer.from([0x05, methods.length, ...methods]))
    const hello = await reader.readExact(2, signal)
    if (hello[0] !== 0x05) throw new Error('SOCKS5 代理响应版本不正确')
    const method = hello[1]
    if (method === 0xff) throw new Error('SOCKS5 代理不接受当前认证方式')
    if (method === 0x02) {
      if (!hasAuth) throw new Error('SOCKS5 代理要求用户名密码，但代理地址中未配置')
      const user = Buffer.from(parsed.username, 'utf8')
      const pass = Buffer.from(parsed.password, 'utf8')
      if (user.length > 255 || pass.length > 255) throw new Error('SOCKS5 用户名或密码过长')
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
      const authReply = await reader.readExact(2, signal)
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) throw new Error('SOCKS5 代理认证失败，请检查用户名和密码')
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 代理选择了不支持的认证方式（${method}）`)
    }

    let address
    const family = net.isIP(targetHost)
    if (family === 4) {
      address = Buffer.from([0x01, ...targetHost.split('.').map((part) => Number(part))])
    } else if (family === 6) {
      address = Buffer.concat([Buffer.from([0x04]), ipv6Bytes(targetHost)])
    } else {
      const domain = Buffer.from(targetHost, 'utf8')
      if (domain.length === 0 || domain.length > 255) throw new Error('目标主机名过长')
      address = Buffer.concat([Buffer.from([0x03, domain.length]), domain])
    }
    const portBuffer = Buffer.alloc(2)
    portBuffer.writeUInt16BE(targetPort, 0)
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBuffer]))

    const reply = await reader.readExact(4, signal)
    if (reply[0] !== 0x05) throw new Error('SOCKS5 代理响应版本不正确')
    const code = reply[1]
    if (code !== 0x00) {
      const reasons = {
        1: '一般失败',
        2: '连接被规则禁止',
        3: '网络不可达',
        4: '主机不可达',
        5: '连接被拒绝',
        6: 'TTL 过期',
        7: '不支持的命令',
        8: '不支持的地址类型',
      }
      throw new Error(`SOCKS5 代理连接目标失败：${reasons[code] ?? `错误码 ${code}`}`)
    }
    const addressType = reply[3]
    if (addressType === 0x01) await reader.readExact(4 + 2, signal)
    else if (addressType === 0x04) await reader.readExact(16 + 2, signal)
    else if (addressType === 0x03) {
      const length = (await reader.readExact(1, signal))[0]
      await reader.readExact(length + 2, signal)
    } else {
      throw new Error(`SOCKS5 代理返回了未知地址类型（${addressType}）`)
    }
  } catch (error) {
    socket.destroy()
    throw error
  }
  reader.release()
  return socket
}

/** Establish a tunnel to `targetHost:targetPort` through the parsed proxy. */
function connectThroughProxy(parsed, targetHost, targetPort, signal) {
  return parsed.kind === 'socks5'
    ? socks5Tunnel(parsed, targetHost, targetPort, signal)
    : httpConnectTunnel(parsed, targetHost, targetPort, signal)
}

/** Wrap the tunnel socket in TLS for an https:// target. */
function wrapTargetTls(socket, targetHost, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    const isIp = net.isIP(targetHost) !== 0
    const tlsSocket = tls.connect({
      socket,
      ...(isIp ? { host: targetHost } : { servername: targetHost }),
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: true,
    })
    const cleanup = () => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      tlsSocket.removeListener('secureConnect', onReady)
      tlsSocket.removeListener('error', onError)
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const onReady = () => finish(resolve, tlsSocket)
    const onError = (error) => {
      tlsSocket.destroy()
      finish(reject, new Error(`与目标建立 TLS 失败：${error instanceof Error ? error.message : String(error)}`))
    }
    const onAbort = () => {
      tlsSocket.destroy()
      finish(reject, abortError(signal))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    tlsSocket.once('secureConnect', onReady)
    tlsSocket.once('error', onError)
  })
}

/**
 * Send one HTTP/1.1 request over an established (and, for HTTPS, TLS-wrapped)
 * socket and collect the whole body.
 */
function sendRequestOverSocket(socket, targetUrl, method, headers, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    let request
    const targetHost = bareHost(targetUrl.hostname)
    const port = targetUrl.port.length > 0 ? Number(targetUrl.port) : targetUrl.protocol === 'https:' ? 443 : 80
    const requestHeaders = {
      host: targetUrl.host,
      'user-agent': 'dsh-skill-pool',
      'accept-encoding': 'identity',
      connection: 'close',
      ...headers,
    }
    const cleanup = () => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(error)
    }
    const onAbort = () => {
      if (settled) return
      request?.destroy(abortError(signal))
      fail(abortError(signal))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    try {
      request = http.request(
        {
          host: targetHost,
          port,
          method,
          path: `${targetUrl.pathname || '/'}${targetUrl.search || ''}`,
          headers: requestHeaders,
          createConnection: () => socket,
        },
        (response) => {
          const chunks = []
          let size = 0
          response.on('data', (chunk) => {
            size += chunk.length
            if (size > MAX_RESPONSE_BYTES) {
              fail(new Error('代理响应过大'))
              request.destroy()
              return
            }
            chunks.push(chunk)
          })
          response.on('end', () => {
            if (settled) return
            settled = true
            cleanup()
            const body = Buffer.concat(chunks)
            socket.destroy()
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body })
          })
          response.on('error', (error) => fail(error))
        },
      )
    } catch (error) {
      fail(error)
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    request.on('error', (error) => fail(error))
    request.end()
  })
}

/** Response facade matching the parts of fetch's Response the library uses. */
function responseOf({ status, headers, body }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async arrayBuffer() {
      return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
    },
    async text() {
      return body.toString('utf8')
    },
    async json() {
      return JSON.parse(body.toString('utf8'))
    },
  }
}

/**
 * Fetch a URL through a proxy.
 *
 * With a blank/absent proxy this delegates to the platform `fetch`, so direct
 * installs keep their existing behaviour. With a proxy it builds the tunnel
 * itself and follows the same 30x redirects fetch would.
 *
 * @param {string|URL} input - target URL.
 * @param {object} [options] - fetch-plus-proxy options.
 * @param {string} [options.proxy] - proxy URL; empty means direct fetch.
 * @param {object} [options.headers] - request headers.
 * @param {string} [options.method] - HTTP method (default GET).
 * @param {AbortSignal} [options.signal] - cancellation/deadline signal.
 * @param {number} [options.timeoutMs] - deadline in ms.
 * @param {string} [options.redirect] - 'follow' (default) or 'manual'.
 * @param {number} [options.maxRedirects] - redirect cap (default 5).
 * @returns {Promise<object>} fetch-like response.
 */
export async function proxyFetch(input, options = {}) {
  const { proxy, signal: externalSignal, timeoutMs, redirect = 'follow', maxRedirects = 5, ...fetchOptions } = options
  const parsedProxy = parseProxyUrl(proxy)
  if (parsedProxy === null) {
    const init = { ...fetchOptions }
    if (externalSignal !== undefined) init.signal = externalSignal
    return await fetch(input, init)
  }

  const { signal, cleanup } = combineSignal(externalSignal, timeoutMs)
  let method = String(fetchOptions.method ?? 'GET').toUpperCase()
  let headers = { ...(fetchOptions.headers ?? {}) }
  try {
    let current
    try {
      current = input instanceof URL ? new URL(input.href) : new URL(String(input))
    } catch {
      throw new Error('目标地址无效')
    }
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (current.protocol !== 'http:' && current.protocol !== 'https:') {
        throw new Error(`不支持的协议：${current.protocol}`)
      }
      const targetHost = bareHost(current.hostname)
      const targetPort = current.port.length > 0 ? Number(current.port) : current.protocol === 'https:' ? 443 : 80
      const tunnel = await connectThroughProxy(parsedProxy, targetHost, targetPort, signal)
      const socket = current.protocol === 'https:' ? await wrapTargetTls(tunnel, targetHost, signal) : tunnel
      const response = await sendRequestOverSocket(socket, current, method, headers, signal)
      const location = response.headers?.location
      if (
        redirect === 'follow' &&
        [301, 302, 303, 307, 308].includes(response.status) &&
        typeof location === 'string' &&
        location.length > 0
      ) {
        if (hop >= maxRedirects) throw new Error('重定向次数过多')
        const next = new URL(location, current)
        if (response.status === 303) method = 'GET'
        if (next.host !== current.host) {
          for (const key of Object.keys(headers)) {
            if (/^(authorization|private-token|cookie|proxy-authorization)$/i.test(key)) delete headers[key]
          }
        }
        current = next
        continue
      }
      return responseOf(response)
    }
    throw new Error('重定向次数过多')
  } catch (error) {
    if (signal?.aborted) {
      const reason = signal.reason
      if (reason instanceof Error) throw reason
      throw abortError(signal)
    }
    throw error
  } finally {
    cleanup()
  }
}

/**
 * Probe GitHub through one candidate proxy without changing the active policy.
 *
 * @param {object} options - probe options.
 * @param {string} options.proxy - proxy URL to test.
 * @param {string} [options.target] - probe URL (tests override it).
 * @param {number} [options.timeoutMs] - deadline in ms.
 * @param {AbortSignal} [options.signal] - optional cancellation signal.
 * @returns {Promise<{reachable: boolean, status: number, ms: number, error: string, target: string, proxy: string}>} probe result.
 */
export async function testProxyConnection({
  proxy,
  target = DEFAULT_PROXY_TEST_TARGET,
  timeoutMs = DEFAULT_TEST_TIMEOUT_MS,
  signal,
} = {}) {
  const parsed = validateProxyUrl(proxy)
  const started = Date.now()
  try {
    const response = await proxyFetch(target, {
      proxy: parsed.normalized,
      method: 'GET',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-skill-pool' },
      timeoutMs,
      signal,
    })
    const ms = Date.now() - started
    if (!response.ok) {
      return {
        reachable: false,
        status: response.status,
        ms,
        error: `目标返回 HTTP ${response.status}`,
        target,
        proxy: parsed.display,
      }
    }
    // Drain a small probe body so a proxy that connects but cannot deliver a
    // response is not reported as healthy.
    await response.text()
    return { reachable: true, status: response.status, ms, error: '', target, proxy: parsed.display }
  } catch (error) {
    return {
      reachable: false,
      status: 0,
      ms: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
      target,
      proxy: parsed.display,
    }
  }
}
