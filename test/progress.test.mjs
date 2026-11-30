// dsh-git-sidebar —— 实时进度与「只读不排队」的回归测试
// ============================================================================
// 这组用例守的是三件用户能直接看见的事：
//
//   1. 获取 / 拉取 / 推送时，面板**看得到过程**（而不是一圈转动的点）：
//      git 的进度在 stderr 上、且只有 `--progress` 才会在管道里输出；
//      host 把 stderr 按 `\r` / `\n` 切成行，包成 NDJSON 一段段推给面板。
//   2. 一次卡住的 fetch **不会**把同仓库的只读操作（列分支 / diff）一起堵住：
//      实测日志里 branches 曾因此从 112ms 变成 120 秒。
//   3. `curl 56 / OpenSSL unexpected eof` 这类「连到一半被掐断」也被认成网络问题，
//      面板才会给出「去设置 → 网络加速」这个入口。
//
// 分三层：纯函数（切行 / 参数注入 / 排队判定）→ 路由（假 req/res）→
// 真 HTTP 服务（确认分块响应在真实 node http 上不会被攒住）。
// ============================================================================

import test, { after, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  OPS,
  PROGRESS_OPS,
  apply,
  classifyNetworkFailure,
  cleanProgressLine,
  createProgressSink,
  needsDirLock,
  resetCsrfTokens,
  runGitStream,
  takeProgressLines,
  withProgressFlag,
} from '../lib/index.js'

const execFileAsync = promisify(execFile)

/** 跑一条真 git；失败就抛（这些用例的前置条件必须真的成立）。 */
async function git(argv, cwd) {
  const result = await execFileAsync('git', argv, { cwd, timeout: 30000 })
  return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') }
}

// ── 1. 纯函数：进度行的切分与清洗 ─────────────────────────────────────────

test('progress：\\r 与 \\n 都是进度帧分隔符，未收尾的留在 rest', () => {
  // git 的原位刷新（Receiving objects: 45% → 90%）用 \r，普通行用 \n。
  // 只认 \n 的话，一个长下载会攒成一整行，中途一个字都送不出去。
  const step = takeProgressLines('Receiving objects: 45%\rReceiving objects: 90%\nResolving deltas: 100%')
  assert.deepEqual(step.lines, ['Receiving objects: 45%', 'Receiving objects: 90%'])
  assert.equal(step.rest, 'Resolving deltas: 100%', '没有分隔符的尾巴必须留着，等下一块数据')
})

test('progress：空行不产出（\\r\\n 会被切成一个空帧）', () => {
  assert.deepEqual(takeProgressLines('a\r\n\r\nb\r\n').lines, ['a', 'b'])
  assert.deepEqual(takeProgressLines('').lines, [])
})

test('progress：ANSI 转义与控制字符被剥掉，超长行被截断', () => {
  assert.equal(cleanProgressLine('\u001b[KReceiving objects: 10%\u001b[K'), 'Receiving objects: 10%')
  assert.equal(cleanProgressLine('  From github.com:o/r  '), 'From github.com:o/r')
  assert.equal(cleanProgressLine('   '), '')
  const cleaned = cleanProgressLine('x'.repeat(1000))
  assert.equal(cleaned.length, 401, '超长行截到 400 字符再加一个省略号')
  assert.ok(cleaned.endsWith('…'))
})

// ── 2. `--progress`：只有联网的四条命令需要 ────────────────────────────────

test('progress：fetch/pull/push/clone 会被补上 --progress，插在子命令之后', () => {
  assert.deepEqual(
    withProgressFlag(['fetch', '--all', '--prune'], 'fetch'),
    ['fetch', '--progress', '--all', '--prune'],
  )
  assert.deepEqual(
    withProgressFlag(['push', 'origin', 'HEAD'], 'push'),
    ['push', '--progress', 'origin', 'HEAD'],
  )
  assert.deepEqual(
    withProgressFlag(['clone', '--depth', '1', 'u'], 'clone'),
    ['clone', '--progress', '--depth', '1', 'u'],
  )
})

test('progress：带过 --progress 的不重复插，非进度操作原样返回', () => {
  assert.deepEqual(withProgressFlag(['fetch', '--progress'], 'fetch'), ['fetch', '--progress'])
  assert.deepEqual(withProgressFlag(['status'], 'status'), ['status'])
  assert.deepEqual(withProgressFlag(['diff', '--', 'a'], 'diff'), ['diff', '--', 'a'])
  assert.deepEqual(withProgressFlag([], 'fetch'), [])
  assert.deepEqual(withProgressFlag(null, 'fetch'), [])
})

test('progress：PROGRESS_OPS 与「会跑几十秒的联网操作」完全一致', () => {
  assert.deepEqual(
    [...PROGRESS_OPS].sort(),
    ['clone', 'fetch', 'pull', 'push', 'pushSameName', 'pushUpstream'],
  )
  // 反向：表里的每一条都真的是联网操作（本地操作不该走进度流）。
  for (const op of PROGRESS_OPS) {
    const spec = OPS[op]
    assert.ok(spec !== undefined, op + ' 必须真的在注册表里')
    assert.equal(spec.network, true, op + ' 必须是联网操作')
  }
})

// ── 3. 只读操作不排进目录写锁 ─────────────────────────────────────────────

test('progress：纯读操作不排队，写操作与多步操作仍然排队', () => {
  for (const op of ['branches', 'remoteBranches', 'compare', 'diff', 'show', 'showFile', 'stashList', 'logPage']) {
    assert.equal(OPS[op].readOnly, true, op + ' 应该在注册表里标成 readOnly')
    assert.equal(needsDirLock(op), false, op + ' 是纯读操作，不该等一次卡住的 fetch')
  }
  for (const op of ['fetch', 'pull', 'push', 'commit', 'add', 'addAll', 'checkout', 'deleteBranch', 'stashApply', 'setUpstream']) {
    assert.equal(needsDirLock(op), true, op + ' 会写仓库，必须排队')
  }
  // 多步 / 未知操作保守进锁：宁可多排一次队，也不能让两个写操作交错。
  for (const op of ['stashPull', 'stashSwitch', 'adoptRemote', '不存在的操作']) {
    assert.equal(needsDirLock(op), true, op + ' 必须进锁')
  }
})

// ── 4. 失败分类：连到一半被掐断也算网络问题 ───────────────────────────────

test('progress：curl 56 / OpenSSL unexpected eof 被认成网络问题', () => {
  // 实测现场：直连 github 卡了 121 秒后就是这一句，而它原先被漏判成
  // 「与网络无关」，于是面板连「去设置 → 网络加速」都不给。
  const real = 'error: RPC failed; curl 56 OpenSSL SSL_read: OpenSSL/3.5.7: '
    + 'error:0A000126:SSL routines::unexpected eof while reading, errno 0'
  assert.equal(classifyNetworkFailure(real), 'network')
  assert.equal(classifyNetworkFailure('error: RPC failed; curl 52 Empty reply from server'), 'network')
  assert.equal(classifyNetworkFailure('fatal: unable to access ...: Could not resolve host: github.com'), 'network')
  assert.equal(classifyNetworkFailure('remote end hung up unexpectedly'), 'network')
  // 服务器答复了就还是「不是网络问题」——不能把 404/502 引到网络排查上。
  assert.equal(classifyNetworkFailure('error: The requested URL returned error: 502'), null)
})

// ── 5. 进度流的收尾契约（纯 sink） ────────────────────────────────────────

function makeStreamResponse() {
  const chunks = []
  const state = { status: 0, headers: null, ended: false }
  const response = {
    writeHead(status, headers) {
      state.status = status
      state.headers = headers
    },
    write(text) {
      chunks.push(String(text))
    },
    end(text) {
      // 不流式的那条路是 writeHead + end(JSON)；把 end 的参数也收进 chunks，
      // 这样同一个替身既能测流式（多次 write）也能测普通 JSON（一次 end）。
      if (text !== undefined && text !== null) chunks.push(String(text))
      state.ended = true
    },
    on() {},
  }
  const records = () => chunks.join('').split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line))
  return { state, response, records }
}

test('progress：sink 写 NDJSON，带 no-buffer 头，结果记录在最后一条', () => {
  const out = makeStreamResponse()
  const sink = createProgressSink(out.response)
  assert.ok(sink !== null)
  assert.equal(out.state.status, 200)
  assert.equal(out.state.headers['content-type'], 'application/x-ndjson; charset=utf-8')
  assert.equal(out.state.headers['x-accel-buffering'], 'no', '不写这条，反向代理会把进度攒到最后一口气全给')
  assert.equal(out.state.headers['cache-control'], 'no-store')

  sink.progress('Receiving objects:  5% (1/20)')
  sink.phase('正在连接远端…')
  sink.finish({ ok: true, state: null })
  const records = out.records()
  assert.deepEqual(records.map((r) => r.type), ['progress', 'phase', 'result'])
  assert.equal(records[0].line, 'Receiving objects:  5% (1/20)')
  assert.equal(records[2].ok, true)
  assert.equal(out.state.ended, true)

  // 收尾之后再写就是「end 之后 write」，必须被挡掉。
  sink.progress('迟到的进度')
  assert.equal(out.records().length, 3)
})

test('progress：不支持 write 的 response 返回 null（自动退回普通 JSON）', () => {
  assert.equal(createProgressSink({ writeHead() {}, end() {} }), null)
  assert.equal(createProgressSink(null), null)
  assert.equal(createProgressSink(undefined), null)
})

// ── 6. 路由集成（假 req/res） ─────────────────────────────────────────────

let home = null
let repo = null

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'git-sidebar-progress-'))
  repo = await mkdtemp(join(tmpdir(), 'git-sidebar-progress-repo-'))
  await git(['init', '-q', '-b', 'main'], repo)
  await git(['config', 'user.email', 'progress@example.com'], repo)
  await git(['config', 'user.name', 'progress'], repo)
  await git(['commit', '-q', '--allow-empty', '-m', 'init'], repo)
})

after(async () => {
  if (home !== null) await rm(home, { recursive: true, force: true })
  if (repo !== null) await rm(repo, { recursive: true, force: true })
})

beforeEach(() => {
  process.env.DSH_HOME = home
  resetCsrfTokens()
})

function makeCtx() {
  const routes = []
  const server = {
    register(route) {
      routes.push(route)
      return () => {}
    },
  }
  const ctx = {
    get(name) {
      return name === 'webServer' ? server : undefined
    },
    inject() {},
    effect(callback) {
      callback()
      return () => {}
    },
  }
  return { ctx, routes }
}

/** 走一遍 apply，拿到真实注册的 op 路由（与真的加载插件一致）。 */
function mountOpRoute() {
  const { ctx, routes } = makeCtx()
  apply(ctx, { logFile: join(home, 'test-progress.log') })
  const route = routes.find((item) => item.path === '/git-sidebar/op')
  assert.ok(route !== undefined, '没有注册 /git-sidebar/op')
  return route
}

/** 假请求：readJsonBody 会 for-await 遍历它。 */
function makeRequest(body) {
  const chunks = [Buffer.from(JSON.stringify(body), 'utf8')]
  return {
    method: 'POST',
    url: '/git-sidebar/op',
    headers: {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

test('progress：[路由] stream:true 回 NDJSON，最后一条是完整结果', async () => {
  const route = mountOpRoute()
  const out = makeStreamResponse()
  await route.handler(makeRequest({ op: 'branches', dir: repo, stream: true, noState: true }), out.response)

  assert.equal(out.state.status, 200)
  assert.match(String(out.state.headers['content-type']), /application\/x-ndjson/)
  const records = out.records()
  assert.equal(records[0].type, 'start', '第一条要先说清这次要跑什么')
  assert.equal(records[0].op, 'branches')
  const last = records[records.length - 1]
  assert.equal(last.type, 'result')
  assert.equal(last.ok, true)
  assert.ok(Array.isArray(last.branches.items), '结果体与不流式时是同一份')
  assert.equal(last.branches.items[0].name, 'main')
  // 本地只读操作不该被塞进 --progress。
  assert.ok(!String(last.command).includes('--progress'), '实际：' + String(last.command))
})

test('progress：[路由] 不传 stream 时仍是普通 JSON（老客户端一字不变）', async () => {
  const route = mountOpRoute()
  const out = makeStreamResponse()
  await route.handler(makeRequest({ op: 'branches', dir: repo, noState: true }), out.response)
  assert.equal(out.state.headers['content-type'], 'application/json; charset=utf-8')
  const payload = out.records()[0]
  assert.equal(payload.ok, true)
  assert.equal(payload.type, undefined, '普通 JSON 不该带流式的 type 字段')
})

// ── 7. 真 HTTP 服务：分块响应不会被攒住 ───────────────────────────────────

test('progress：[真 HTTP] 流式响应在真实 http 服务上原样到达', async () => {
  const route = mountOpRoute()
  const server = createServer((request, response) => {
    route.handler(request, response)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/git-sidebar/op', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'branches', dir: repo, stream: true, noState: true }),
    })
    assert.equal(response.status, 200)
    assert.match(String(response.headers.get('content-type')), /application\/x-ndjson/)
    const text = await response.text()
    const records = text.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line))
    assert.ok(records.length >= 2, '至少要有 start 与 result 两条：' + text)
    assert.equal(records[records.length - 1].type, 'result')
    assert.equal(records[records.length - 1].ok, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

// ── 8. 流式执行本身：stdout 收齐、stderr 逐行回调 ──────────────────────────

test('progress：runGitStream 收齐 stdout，并把 stderr 逐行回调出去', async () => {
  const lines = []
  const result = await runGitStream(['log', '--oneline', '-n', '1'], repo, {
    timeoutMs: 20000,
    onLine: (line) => lines.push(line),
  })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /init/, 'stdout 必须整份收齐（解析依赖它）')

  // 失败路径：一条必定报错的命令，它的 stderr 也要能被看见。
  const bad = []
  const failed = await runGitStream(['rev-parse', '--verify', '没有这个引用'], repo, {
    timeoutMs: 20000,
    onLine: (line) => bad.push(line),
  })
  assert.notEqual(failed.code, 0)
  assert.ok(bad.length > 0, '失败时 stderr 也要逐行回调出来：' + failed.stderr)
})

test('progress：runGitStream 的 onLine 抛异常不会影响 git 与返回值', async () => {
  const result = await runGitStream(['log', '--oneline', '-n', '1'], repo, {
    timeoutMs: 20000,
    onLine: () => {
      throw new Error('回调里的意外')
    },
  })
  assert.equal(result.code, 0, '回调是旁路，它出错不能让这次 git 变成失败')
  assert.match(result.stdout, /init/)
})