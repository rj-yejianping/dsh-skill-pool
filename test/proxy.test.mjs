/**
 * Proxy transport tests over real loopback sockets.
 *
 * A tiny HTTP CONNECT proxy and a tiny SOCKS5 proxy run in-process against
 * loopback HTTP targets, so no external network is touched. The HTTPS path is
 * exercised by a child process that trusts a temporary test CA through
 * `NODE_EXTRA_CA_CERTS` (normal certificate verification stays enabled).
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { connect as netConnect, createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  cleanProxyUrl,
  parseProxyUrl,
  proxyFetch,
  testProxyConnection,
  validateProxyUrl,
} from '../src/proxy.js'
import { checkGitSource, configureLibrary } from '../src/library.js'

const proxyModuleUrl = pathToFileURL(fileURLToPath(new URL('../src/proxy.js', import.meta.url))).href

/** Start a loopback HTTP origin with the given handler. */
async function startHttpTarget(handler) {
  const server = createHttpServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/**
 * Start a minimal HTTP CONNECT proxy.
 * @param {object} [options] - proxy fixture options.
 * @param {string} [options.auth] - required `user:pass`; enforces 407.
 * @returns {Promise<{url: string, close: () => Promise<void>, requests: () => number}>} proxy fixture.
 */
async function startConnectProxy({ auth = '' } = {}) {
  let requests = 0
  const sockets = new Set()
  const server = createHttpServer((request, response) => {
    response.writeHead(405)
    response.end('CONNECT only')
  })
  server.on('connect', (request, clientSocket, head) => {
    requests += 1
    sockets.add(clientSocket)
    clientSocket.on('close', () => sockets.delete(clientSocket))
    if (auth.length > 0) {
      const expected = `Basic ${Buffer.from(auth, 'utf8').toString('base64')}`
      if (request.headers['proxy-authorization'] !== expected) {
        clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n')
        return
      }
    }
    const separator = request.url.lastIndexOf(':')
    const host = request.url.slice(0, separator).replace(/^\[|\]$/g, '')
    const port = Number(request.url.slice(separator + 1))
    const upstream = netConnect({ host, port }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    sockets.add(upstream)
    upstream.on('close', () => sockets.delete(upstream))
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests: () => requests,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

/**
 * Start a minimal SOCKS5 proxy (no-auth or username/password, IPv4 and domain).
 * @param {object} [options] - proxy fixture options.
 * @param {string} [options.username] - required username.
 * @param {string} [options.password] - required password.
 * @returns {Promise<{url: string, close: () => Promise<void>}>} proxy fixture.
 */
async function startSocks5Proxy({ username = '', password = '' } = {}) {
  const requireAuth = username.length > 0 || password.length > 0
  const sockets = new Set()
  const server = createTcpServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let buffer = Buffer.alloc(0)
    let stage = 'greeting'

    const consume = () => {
      if (stage === 'greeting') {
        if (buffer.length < 2) return false
        if (buffer[0] !== 0x05) {
          socket.destroy()
          return false
        }
        const methodCount = buffer[1]
        if (buffer.length < 2 + methodCount) return false
        const methods = [...buffer.subarray(2, 2 + methodCount)]
        buffer = buffer.subarray(2 + methodCount)
        if (requireAuth) {
          if (!methods.includes(0x02)) {
            socket.write(Buffer.from([0x05, 0xff]))
            socket.destroy()
            return false
          }
          socket.write(Buffer.from([0x05, 0x02]))
          stage = 'auth'
        } else {
          if (!methods.includes(0x00)) {
            socket.write(Buffer.from([0x05, 0xff]))
            socket.destroy()
            return false
          }
          socket.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
        }
        return true
      }
      if (stage === 'auth') {
        if (buffer.length < 2) return false
        const userLength = buffer[1]
        if (buffer.length < 2 + userLength + 1) return false
        const passLength = buffer[2 + userLength]
        if (buffer.length < 2 + userLength + 1 + passLength) return false
        const user = buffer.subarray(2, 2 + userLength).toString('utf8')
        const pass = buffer.subarray(3 + userLength, 3 + userLength + passLength).toString('utf8')
        buffer = buffer.subarray(2 + userLength + 1 + passLength)
        if (user !== username || pass !== password) {
          socket.write(Buffer.from([0x01, 0x01]))
          socket.destroy()
          return false
        }
        socket.write(Buffer.from([0x01, 0x00]))
        stage = 'request'
        return true
      }
      if (stage === 'request') {
        if (buffer.length < 4) return false
        const atyp = buffer[3]
        let host = ''
        let offset = 4
        if (atyp === 0x01) {
          if (buffer.length < offset + 4 + 2) return false
          host = [...buffer.subarray(offset, offset + 4)].join('.')
          offset += 4
        } else if (atyp === 0x04) {
          if (buffer.length < offset + 16 + 2) return false
          const parts = []
          for (let i = 0; i < 16; i += 2) parts.push(buffer.readUInt16BE(offset + i).toString(16))
          host = parts.join(':')
          offset += 16
        } else if (atyp === 0x03) {
          if (buffer.length < offset + 1) return false
          const length = buffer[offset]
          offset += 1
          if (buffer.length < offset + length + 2) return false
          host = buffer.subarray(offset, offset + length).toString('utf8')
          offset += length
        } else {
          socket.destroy()
          return false
        }
        const port = buffer.readUInt16BE(offset)
        offset += 2
        const leftover = buffer.subarray(offset)
        buffer = Buffer.alloc(0)
        stage = 'piping'
        const upstream = netConnect({ host, port }, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (leftover.length > 0) upstream.write(leftover)
          upstream.pipe(socket)
          socket.pipe(upstream)
        })
        sockets.add(upstream)
        upstream.on('close', () => sockets.delete(upstream))
        upstream.on('error', () => socket.destroy())
        socket.on('error', () => upstream.destroy())
        return false
      }
      return false
    }

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (consume()) {}
    })
    socket.on('error', () => {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    url: `${requireAuth ? `socks5://${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : 'socks5://'}127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

test('parseProxyUrl accepts HTTP_PROXY style input and socks5 variants', () => {
  assert.equal(parseProxyUrl(''), null)
  assert.equal(parseProxyUrl('   '), null)
  assert.deepEqual(
    {
      normalized: parseProxyUrl('127.0.0.1:7890').normalized,
      kind: parseProxyUrl('127.0.0.1:7890').kind,
      port: parseProxyUrl('127.0.0.1:7890').port,
    },
    { normalized: 'http://127.0.0.1:7890', kind: 'http', port: 7890 },
  )
  const env = parseProxyUrl('HTTPS_PROXY=http://user:p%40ss@proxy.local:8080')
  assert.equal(env.normalized, 'http://user:p%40ss@proxy.local:8080')
  assert.equal(env.kind, 'http')
  assert.equal(env.username, 'user')
  assert.equal(env.password, 'p@ss')

  const quoted = parseProxyUrl('"socks5://127.0.0.1:1080"')
  assert.equal(quoted.kind, 'socks5')
  assert.equal(quoted.port, 1080)
  assert.equal(quoted.normalized, 'socks5://127.0.0.1:1080')

  const shorthand = parseProxyUrl('socks://127.0.0.1:1080')
  assert.equal(shorthand.kind, 'socks5')
  assert.equal(shorthand.normalized, 'socks5://127.0.0.1:1080')

  const socksh = parseProxyUrl('socks5h://u:p@[::1]:1080')
  assert.equal(socksh.host, '::1')
  assert.equal(socksh.username, 'u')
  assert.equal(socksh.password, 'p')

  assert.throws(() => parseProxyUrl('ftp://127.0.0.1:21'), /只支持/)
  assert.throws(() => parseProxyUrl('http://127.0.0.1:7890/path'), /不能包含路径/)
  assert.throws(() => parseProxyUrl('socks5://:1080'), /无效|缺少主机名/)
})

test('cleanProxyUrl degrades invalid stored values to direct', () => {
  assert.equal(cleanProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080')
  assert.equal(cleanProxyUrl('not a proxy'), '')
  assert.equal(cleanProxyUrl(''), '')
  assert.throws(() => validateProxyUrl(''), /请填写代理地址/)
})

test('proxyFetch tunnels HTTP through an HTTP CONNECT proxy (with Basic auth and redirects)', async () => {
  const target = await startHttpTarget((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (url.pathname === '/json') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true, host: request.headers.host }))
      return
    }
    if (url.pathname === '/redirect') {
      response.writeHead(302, { location: '/json' })
      response.end()
      return
    }
    response.writeHead(404)
    response.end('missing')
  })
  const proxy = await startConnectProxy({ auth: 'alice:s3cret' })
  try {
    await assert.rejects(
      () => proxyFetch(`${target.url}/json`, { proxy: proxy.url }),
      /代理需要认证（HTTP 407）/,
    )

    const proxied = await proxyFetch(`${target.url}/redirect`, {
      proxy: proxy.url.replace('http://', 'http://alice:s3cret@'),
    })
    assert.equal(proxied.ok, true)
    assert.equal(proxied.status, 200)
    assert.deepEqual(await proxied.json(), { ok: true, host: `127.0.0.1:${target.port}` })
    assert.ok(proxy.requests() >= 2)

    const directFetch = await proxyFetch(`${target.url}/json`, { proxy: '' })
    assert.equal(directFetch.ok, true)
    assert.equal((await directFetch.json()).ok, true)

    const probe = await testProxyConnection({ proxy: proxy.url.replace('http://', 'http://alice:s3cret@'), target: `${target.url}/json` })
    assert.equal(probe.reachable, true)
    assert.equal(probe.status, 200)
    assert.match(probe.proxy, /^http:\/\/127\.0\.0\.1:/)
  } finally {
    await proxy.close()
    await target.close()
  }
})

test('testProxyConnection reports an unreachable proxy without throwing', async () => {
  const proxy = await startConnectProxy()
  const deadPort = proxy.url
  await proxy.close()
  const probe = await testProxyConnection({ proxy: deadPort, target: 'http://127.0.0.1:1/', timeoutMs: 2000 })
  assert.equal(probe.reachable, false)
  assert.equal(probe.status, 0)
  assert.match(probe.error, /连接|代理/)
})

test('proxyFetch tunnels through SOCKS5 without auth, with auth and with domain targets', async () => {
  const target = await startHttpTarget((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('hello socks')
  })
  const noAuth = await startSocks5Proxy()
  const withAuth = await startSocks5Proxy({ username: 'bob', password: 'p@ss' })
  try {
    for (const [proxy, host] of [
      [noAuth.url, '127.0.0.1'],
      [noAuth.url, 'localhost'],
      [withAuth.url, '127.0.0.1'],
    ]) {
      const response = await proxyFetch(`http://${host}:${target.port}/`, { proxy })
      assert.equal(response.status, 200)
      assert.equal(await response.text(), 'hello socks')
    }

    await assert.rejects(
      () =>
        proxyFetch(`http://127.0.0.1:${target.port}/`, {
          proxy: withAuth.url.replace('bob:p%40ss', 'bob:wrong'),
        }),
      /认证失败/,
    )
  } finally {
    await noAuth.close()
    await withAuth.close()
    await target.close()
  }
})

test('proxyFetch verifies HTTPS through a CONNECT proxy with a trusted CA', async (t) => {
  if (spawnSync('openssl', ['version'], { stdio: 'ignore' }).status !== 0) {
    t.skip('openssl is unavailable')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'rp-proxy-tls-'))
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  )
  const https = await import('node:https')
  const server = https.createServer(
    { key: readFileSync(keyPath), cert: readFileSync(certPath) },
    (request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ secure: true, host: request.headers.host }))
    },
  )
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const proxy = await startConnectProxy()
  try {
    const script = `
      import { proxyFetch } from ${JSON.stringify(proxyModuleUrl)}
      const response = await proxyFetch(process.env.TARGET_URL, { proxy: process.env.PROXY_URL })
      console.log(JSON.stringify({ status: response.status, body: await response.json() }))
    `
    const env = {
      ...process.env,
      NODE_EXTRA_CA_CERTS: certPath,
      TARGET_URL: `https://localhost:${port}/`,
      PROXY_URL: proxy.url,
    }
    const child = await new Promise((resolve, reject) => {
      import('node:child_process').then(({ execFile }) => {
        execFile(process.execPath, ['--input-type=module', '-e', script], { env }, (error, stdout, stderr) => {
          if (error) reject(new Error(`${error.message}\n${stderr}`))
          else resolve(stdout)
        })
      }, reject)
    })
    const parsed = JSON.parse(child.trim())
    assert.equal(parsed.status, 200)
    assert.deepEqual(parsed.body, { secure: true, host: `localhost:${port}` })
  } finally {
    await proxy.close()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('configureLibrary routes GitLab API checks through the proxy and clearing it restores direct access', async () => {
  const target = await startHttpTarget((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (url.pathname.endsWith('/repository/commits/main')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: 'proxied-sha-123' }))
      return
    }
    response.writeHead(404)
    response.end('missing')
  })
  const proxy = await startConnectProxy()
  const source = {
    id: 'src_proxy',
    kind: 'git',
    url: `${target.url}/group/project`,
    branch: 'main',
    sha: '',
  }
  try {
    configureLibrary({ proxy: proxy.url })
    const viaProxy = await checkGitSource({ source })
    assert.equal(viaProxy.remote, 'proxied-sha-123')
    assert.equal(viaProxy.status, 'update-available')
    const proxiedRequests = proxy.requests()
    assert.ok(proxiedRequests >= 1, 'the API check went through the proxy')

    configureLibrary({ proxy: '' })
    const direct = await checkGitSource({ source })
    assert.equal(direct.remote, 'proxied-sha-123')
    assert.equal(proxy.requests(), proxiedRequests, 'direct mode bypasses the proxy')
  } finally {
    configureLibrary({ proxy: '' })
    await proxy.close()
    await target.close()
  }
})
