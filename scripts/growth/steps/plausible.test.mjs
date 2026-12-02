import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createRedactor } from '../lib/redact.mjs'
import { STATUS } from '../lib/steps.mjs'
import { environmentTarget } from '../lib/targets.mjs'
import {
  environmentSites,
  OWNER_KEYCHAIN,
  plausibleStep,
  READ_EXPRESSION,
  remoteCommand,
  sshSettings,
  WRITE_EXPRESSION,
} from './plausible.mjs'

const GOALS = [
  'sign_up',
  'upload',
  'generate_start',
  'generate_success',
  'generate_fail',
  'paywall_view',
  'checkout_start',
  'payment_success',
]
const PROPS = ['source', 'landing_path', 'locale', 'plan', 'device']
const OWNER = 'owner.secret@example.org'

function targetsWith(vars = {}, analytics = {}) {
  return {
    template: null,
    environments: {
      production: environmentTarget('production', {
        APP_URL: 'https://example.org',
        PLAUSIBLE_HOST: 'https://stats.example',
        ...vars.production,
      }),
      staging: environmentTarget('staging', {
        APP_URL: 'https://staging.example.org',
        PLAUSIBLE_HOST: 'https://stats.example',
        ...vars.staging,
      }),
    },
    adminMcp: { enabled: false },
    analytics: { enabled: true, tool: 'plausible', goals: GOALS, props: PROPS, ...analytics },
  }
}

/** 远端命令中嵌入的 base64 参数（固定模板中唯一的可变部分）。 */
const payloadOf = (remote) => /Base\.decode64!\(\\"([^"\\]*)\\"\)/.exec(remote)?.[1]
const decode = (remote) => JSON.parse(Buffer.from(payloadOf(remote), 'base64').toString('utf8'))

/**
 * 假执行器：按远端命令中的表达式模板区分只读与写入，返回预设输出。
 * @param {object} handlers { read(payload) → result, write(payload) → result }
 */
function fakeExec(handlers) {
  const calls = []
  const exec = async (command, args, options) => {
    calls.push({ command, args, options })
    const remote = args.at(-1)
    const payload = decode(remote)
    const kind = remote.includes('Plausible.Sites.create') ? 'write' : 'read'
    const handler = handlers[kind]
    if (!handler) throw new Error(`没有预期 ${kind} 调用`)
    const result = handler(payload)
    return typeof result === 'object' && 'code' in result
      ? { stdout: '', stderr: '', ...result }
      : { code: 0, stdout: `${JSON.stringify(result)}\n`, stderr: '' }
  }
  return { exec, calls }
}

const existing = (domain, { goals = GOALS, props = PROPS } = {}) => ({
  domain,
  existed: true,
  goals,
  props,
})

function makeCtx({ targets = targetsWith(), exec, apply = false, owner, env = {} }) {
  const redact = createRedactor()
  const reads = []
  return {
    reads,
    redact,
    ctx: {
      targets,
      options: { apply, timezone: 'Asia/Taipei' },
      env,
      exec,
      redact,
      keychain: {
        async read(item, { envVar } = {}) {
          reads.push({ item, envVar })
          if (owner) {
            redact.add(owner)
            return { ok: true, value: owner, source: 'keychain' }
          }
          return { ok: false, reason: 'missing', message: `钥匙串中没有条目 ${item}` }
        },
      },
    },
  }
}

/**
 * 断言结果与全部远端命令中不出现属主邮箱明文，且 base64 参数只含 base64 字符集。
 * 这只说明命令行里没有明文、参数无法注入，不代表邮箱被隐藏：base64 在 ssh 的进程参数中，
 * 本机与 stats 服务器上用 ps 都能看到并解码（邮箱不是密钥，见 design 决策 5）。
 */
function assertNoLeak(result, calls) {
  assert.ok(!JSON.stringify(result).includes(OWNER), '结果中出现了属主邮箱')
  for (const { command, args, options } of calls) {
    assert.equal(command, 'ssh')
    assert.equal(options.input, '')
    const remote = args.at(-1)
    assert.ok(!args.join(' ').includes(OWNER), '远端命令中出现了属主邮箱明文')
    assert.match(payloadOf(remote), /^[A-Za-z0-9+/]+={0,2}$/)
    // 去掉 base64 参数后，剩下的部分就是固定模板
    const template = remote.replace(payloadOf(remote), '__PAYLOAD__')
    assert.ok(
      template.endsWith(`"${READ_EXPRESSION}"`) || template.endsWith(`"${WRITE_EXPRESSION}"`),
      '远端命令不是固定模板',
    )
  }
}

describe('表达式模板', () => {
  it('只读模板不调用任何写入函数', () => {
    for (const write of ['Sites.create', 'find_or_create', 'Props.allow', 'Repo.insert'])
      assert.ok(!READ_EXPRESSION.includes(write), write)
  })

  it('模板中没有 shell 双引号内会被展开的字符，引号都已转义', () => {
    for (const expression of [READ_EXPRESSION, WRITE_EXPRESSION]) {
      assert.ok(!/[$`]/.test(expression))
      assert.ok(!expression.includes('#{'))
      // 每个双引号前都有反斜杠，反斜杠只用于转义双引号
      assert.ok(!/(^|[^\\])"/.test(expression))
      assert.ok(!/\\[^"]/.test(expression))
    }
  })

  it('远端命令：cd 到 compose 目录，在 plausible 服务中执行 rpc', () => {
    const remote = remoteCommand(READ_EXPRESSION, { sites: ['a.com'] }, '/opt/plausible/deploy')
    assert.match(
      remote,
      /^cd \/opt\/plausible\/deploy && docker compose exec -T plausible \/app\/bin\/plausible rpc "/,
    )
    assert.deepEqual(decode(remote), { sites: ['a.com'] })
  })
})

describe('sshSettings', () => {
  it('默认值与环境变量覆盖', () => {
    assert.deepEqual(sshSettings({}), {
      host: 'plausible-ecs',
      dir: '/opt/plausible/deploy',
      problems: [],
    })
    assert.equal(sshSettings({ GROWTH_PLAUSIBLE_SSH: 'stats' }).host, 'stats')
  })

  it('接受 host 与 user@host', () => {
    for (const host of ['plausible-ecs', 'stats.example.org', 'root@10.0.0.1', 'ops_1@stats-2'])
      assert.deepEqual(sshSettings({ GROWTH_PLAUSIBLE_SSH: host }).problems, [], host)
  })

  it('拒绝可被当成 ssh 选项或拼进 shell 的值', () => {
    for (const host of [
      '-oProxyCommand=x',
      'user@-oProxyCommand=x',
      '@host',
      'user@',
      'a@b@c',
      '.hidden',
      'host name',
      'host;id',
    ])
      assert.equal(sshSettings({ GROWTH_PLAUSIBLE_SSH: host }).problems.length, 1, host)
    assert.equal(sshSettings({ GROWTH_PLAUSIBLE_DIR: '/opt; rm -rf /' }).problems.length, 1)
    assert.equal(sshSettings({ GROWTH_PLAUSIBLE_DIR: 'relative' }).problems.length, 1)
  })
})

describe('environmentSites', () => {
  it('PLAUSIBLE_DOMAIN 与 PLAUSIBLE_SITES 的值去重', () => {
    const target = environmentTarget('production', {
      PLAUSIBLE_DOMAIN: 'ganjiday.com',
      PLAUSIBLE_SITES: 'arcanumber.com=arcanumber.com,ganjiday.com=ganjiday.com',
    })
    assert.deepEqual(environmentSites(target), ['ganjiday.com', 'arcanumber.com'])
  })
})

describe('plausible 步骤', () => {
  it('环境没有配置 site 时不适用，不调用 SSH', async () => {
    const { exec, calls } = fakeExec({})
    const { ctx } = makeCtx({ exec })
    const result = await plausibleStep.run(ctx, 'production')
    assert.equal(result.status, STATUS.na)
    assert.equal(calls.length, 0)
  })

  it('features.analytics 不是 plausible 时不适用', async () => {
    const { exec, calls } = fakeExec({})
    for (const tool of [false, 'posthog']) {
      const { ctx } = makeCtx({
        exec,
        targets: targetsWith(
          { staging: { PLAUSIBLE_DOMAIN: 'demo-staging' } },
          { tool, enabled: tool !== false },
        ),
      })
      assert.equal((await plausibleStep.run(ctx, 'staging')).status, STATUS.na)
    }
    assert.equal(calls.length, 0)
  })

  it('全部就绪：ok，只做一次只读调用，不读属主邮箱，清单以访问域名为键', async () => {
    const { exec, calls } = fakeExec({
      read: ({ sites }) => ({ sites: sites.map((domain) => existing(domain)) }),
    })
    const { ctx, reads } = makeCtx({
      exec,
      apply: true,
      targets: targetsWith({ staging: { PLAUSIBLE_DOMAIN: 'demo-staging' } }),
    })
    const result = await plausibleStep.run(ctx, 'staging')
    assert.equal(result.status, STATUS.ok)
    assert.equal(calls.length, 1)
    assert.deepEqual(reads, [])
    assert.deepEqual(calls[0].args.slice(0, -1), [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=15',
      '--',
      'plausible-ecs',
    ])
    assert.deepEqual(decode(calls[0].args.at(-1)), { sites: ['demo-staging'] })
    assert.deepEqual(result.manifest, {
      plausible: {
        host: 'https://stats.example',
        sites: { 'staging.example.org': 'demo-staging' },
      },
    })
    assertNoLeak(result, calls)
  })

  it('站点在远端警告行之后输出 JSON 也能解析；计划判断只看本模板的目标', async () => {
    const { exec, calls } = fakeExec({
      read: ({ sites }) => ({
        code: 0,
        stdout: `warning: something\n${JSON.stringify({
          sites: sites.map((domain) =>
            existing(domain, { goals: [...GOALS, '404', 'Outbound Link: Click'] }),
          ),
        })}\n`,
      }),
    })
    const { ctx } = makeCtx({
      exec,
      targets: targetsWith({ staging: { PLAUSIBLE_DOMAIN: 'demo-staging' } }),
    })
    const result = await plausibleStep.run(ctx, 'staging')
    assert.equal(result.status, STATUS.ok)
    assertNoLeak(result, calls)
  })

  it('只缺部分目标与属性：计划列出缺项，执行模式只补缺项', async () => {
    const partial = (domain) =>
      existing(domain, {
        goals: GOALS.filter((goal) => goal !== 'upload' && goal !== 'paywall_view'),
        props: ['source', 'landing_path', 'locale'],
      })
    const handlers = {
      read: ({ sites }) => ({ sites: sites.map(partial) }),
      write: ({ sites, goals, props }) => ({
        sites: sites.map((domain) => {
          const before = partial(domain)
          return {
            domain,
            existed: true,
            created: false,
            goals_added: goals.filter((goal) => !before.goals.includes(goal)),
            props_added: props.filter((prop) => !before.props.includes(prop)),
          }
        }),
      }),
    }
    const targets = targetsWith({
      production: { PLAUSIBLE_SITES: 'a.com=a.com,www.b.com=b.com' },
    })

    const plan = fakeExec(handlers)
    const planned = await plausibleStep.run(makeCtx({ exec: plan.exec, targets }).ctx, 'production')
    assert.equal(planned.status, STATUS.planned)
    assert.equal(plan.calls.length, 1)
    assert.deepEqual(planned.actions, [
      'a.com：添加目标 upload、paywall_view；启用属性 plan、device',
      'b.com：添加目标 upload、paywall_view；启用属性 plan、device',
    ])

    const apply = fakeExec(handlers)
    const { ctx, reads } = makeCtx({ exec: apply.exec, targets, apply: true })
    const done = await plausibleStep.run(ctx, 'production')
    assert.equal(done.status, STATUS.done)
    assert.equal(apply.calls.length, 2)
    // site 都已存在，不需要属主邮箱，写入参数中也没有 owner
    assert.deepEqual(reads, [])
    const payload = decode(apply.calls[1].args.at(-1))
    assert.equal(payload.owner, undefined)
    assert.deepEqual(payload.sites, ['a.com', 'b.com'])
    assert.deepEqual(payload.goals, GOALS)
    assert.deepEqual(payload.props, PROPS)
    assert.deepEqual(done.actions, [
      'a.com：已添加目标 upload、paywall_view；已启用属性 plan、device',
      'b.com：已添加目标 upload、paywall_view；已启用属性 plan、device',
    ])
    assert.deepEqual(done.manifest.plausible.sites, { 'a.com': 'a.com', 'b.com': 'b.com' })
    assertNoLeak(done, apply.calls)
  })

  it('site 不存在：缺属主邮箱时阻塞并列出条目名', async () => {
    const { exec, calls } = fakeExec({
      read: ({ sites }) => ({ sites: sites.map((domain) => ({ domain, existed: false })) }),
    })
    const { ctx, reads } = makeCtx({
      exec,
      apply: true,
      targets: targetsWith({ production: { PLAUSIBLE_DOMAIN: 'demo' } }),
    })
    const result = await plausibleStep.run(ctx, 'production')
    assert.equal(result.status, STATUS.blocked)
    assert.equal(calls.length, 1)
    assert.deepEqual(reads, [{ item: OWNER_KEYCHAIN, envVar: 'GROWTH_PLAUSIBLE_OWNER_EMAIL' }])
    assert.equal(result.missing[0].item, OWNER_KEYCHAIN)
    assert.deepEqual(result.actions, [
      `demo：新建 site；添加目标 ${GOALS.join('、')}；启用属性 ${PROPS.join('、')}`,
    ])
    assert.equal(result.manifest, undefined)
  })

  it('site 不存在：计划模式不把属主邮箱发到远端', async () => {
    const { exec, calls } = fakeExec({
      read: ({ sites }) => ({ sites: sites.map((domain) => ({ domain, existed: false })) }),
    })
    const { ctx } = makeCtx({
      exec,
      owner: OWNER,
      targets: targetsWith({ production: { PLAUSIBLE_DOMAIN: 'demo' } }),
    })
    const result = await plausibleStep.run(ctx, 'production')
    assert.equal(result.status, STATUS.planned)
    assert.equal(calls.length, 1)
    assert.equal(decode(calls[0].args.at(-1)).owner, undefined)
    assertNoLeak(result, calls)
  })

  it('site 不存在：执行模式以属主账号和 --timezone 新建，邮箱只在 base64 中', async () => {
    const { exec, calls } = fakeExec({
      read: ({ sites }) => ({ sites: sites.map((domain) => ({ domain, existed: false })) }),
      write: ({ sites, goals, props }) => ({
        sites: sites.map((domain) => ({
          domain,
          existed: false,
          created: true,
          goals_added: goals,
          props_added: props,
        })),
      }),
    })
    const { ctx, redact } = makeCtx({
      exec,
      apply: true,
      owner: OWNER,
      targets: targetsWith({ production: { PLAUSIBLE_DOMAIN: 'demo' } }),
    })
    const result = await plausibleStep.run(ctx, 'production')
    assert.equal(result.status, STATUS.done)
    const payload = decode(calls[1].args.at(-1))
    assert.equal(payload.owner, OWNER)
    assert.equal(payload.timezone, 'Asia/Taipei')
    assert.deepEqual(result.manifest.plausible.sites, { 'example.org': 'demo' })
    assert.deepEqual(redact.findLeaks(result), [])
    assertNoLeak(result, calls)
  })

  it('实例中找不到属主账号：失败并给出手工清单', async () => {
    const { exec, calls } = fakeExec({
      read: ({ sites }) => ({ sites: sites.map((domain) => ({ domain, existed: false })) }),
      write: ({ sites }) => ({
        sites: sites.map((domain) => ({
          domain,
          existed: false,
          created: false,
          error: 'owner_not_found',
        })),
      }),
    })
    const { ctx } = makeCtx({
      exec,
      apply: true,
      owner: OWNER,
      targets: targetsWith({ production: { PLAUSIBLE_DOMAIN: 'demo' } }),
    })
    const result = await plausibleStep.run(ctx, 'production')
    assert.equal(result.status, STATUS.failed)
    assert.match(result.summary, /找不到属主账号/)
    assert.match(result.summary, /部分改动可能已生效/)
    assert.ok(result.actions.some((action) => action.includes('docs/analytics.md §4')))
    assertNoLeak(result, calls)
  })

  it('SSH 失败：failed，只报退出码，给出手工清单', async () => {
    const { exec, calls } = fakeExec({
      read: () => ({ code: 255, stderr: `ssh: connect refused ${OWNER}` }),
    })
    const { ctx } = makeCtx({
      exec,
      owner: OWNER,
      targets: targetsWith({ staging: { PLAUSIBLE_DOMAIN: 'demo-staging' } }),
    })
    const result = await plausibleStep.run(ctx, 'staging')
    assert.equal(result.status, STATUS.failed)
    assert.match(result.summary, /SSH 连接 plausible-ecs 失败（退出码 255）/)
    assert.ok(!result.summary.includes('refused'))
    assert.deepEqual(result.actions, [
      '在 Plausible 后台手工完成（docs/analytics.md §4）：确保 site demo-staging 存在',
      `为每个 site 添加事件目标：${GOALS.join('、')}`,
      `在每个 site 的 Site settings 启用自定义属性：${PROPS.join('、')}`,
    ])
    assertNoLeak(result, calls)
  })

  it('rpc 返回错误：failed，不回显堆栈', async () => {
    const { exec, calls } = fakeExec({
      read: () => ({
        code: 1,
        stdout: '** (UndefinedFunctionError) function Plausible.Sites.get_by_domain/1 is undefined',
      }),
    })
    const { ctx } = makeCtx({
      exec,
      targets: targetsWith({ staging: { PLAUSIBLE_DOMAIN: 'demo-staging' } }),
    })
    const result = await plausibleStep.run(ctx, 'staging')
    assert.equal(result.status, STATUS.failed)
    assert.equal(result.summary, 'rpc 报错（退出码 1）')
    assertNoLeak(result, calls)
  })

  it('输出不是 JSON：failed', async () => {
    const { exec } = fakeExec({ read: () => ({ code: 0, stdout: ':ok\n' }) })
    const { ctx } = makeCtx({
      exec,
      targets: targetsWith({ staging: { PLAUSIBLE_DOMAIN: 'demo-staging' } }),
    })
    const result = await plausibleStep.run(ctx, 'staging')
    assert.equal(result.status, STATUS.failed)
    assert.match(result.summary, /不是预期的 JSON/)
  })

  it('写入阶段 rpc 报错：failed，带缺项与手工清单', async () => {
    const { exec } = fakeExec({
      read: ({ sites }) => ({ sites: sites.map((domain) => existing(domain, { props: [] })) }),
      write: () => ({ code: 1, stdout: '** (MatchError) no match of right hand side value' }),
    })
    const { ctx } = makeCtx({
      exec,
      apply: true,
      targets: targetsWith({ staging: { PLAUSIBLE_DOMAIN: 'demo-staging' } }),
    })
    const result = await plausibleStep.run(ctx, 'staging')
    assert.equal(result.status, STATUS.failed)
    // 写入中途失败时前面的改动可能已生效，提示再跑计划模式核对
    assert.equal(result.summary, 'rpc 报错（退出码 1）；部分改动可能已生效，请再以计划模式运行核对')
    assert.ok(result.actions[0].startsWith('demo-staging：启用属性'))
  })

  describe('写入结果与请求的 site 逐个核对', () => {
    const targets = targetsWith({ production: { PLAUSIBLE_SITES: 'a.com=a.com,b.com=b.com' } })
    const added = (domain) => ({
      domain,
      existed: true,
      created: false,
      goals_added: [],
      props_added: ['device'],
    })
    const runWith = async (write) => {
      const { exec } = fakeExec({
        read: ({ sites }) => ({
          sites: sites.map((domain) => existing(domain, { props: PROPS.slice(0, 4) })),
        }),
        write,
      })
      return plausibleStep.run(makeCtx({ exec, targets, apply: true }).ctx, 'production')
    }

    it('结果少于请求：failed', async () => {
      const result = await runWith(() => ({ sites: [added('a.com')] }))
      assert.equal(result.status, STATUS.failed)
      assert.match(result.summary, /b\.com：rpc 结果中没有这个 site/)
      assert.match(result.summary, /部分改动可能已生效/)
      assert.equal(result.manifest, undefined)
    })

    it('请求的域名不在结果里（数量相同）：failed', async () => {
      const result = await runWith(() => ({ sites: [added('a.com'), added('c.com')] }))
      assert.equal(result.status, STATUS.failed)
      assert.match(result.summary, /b\.com：rpc 结果中没有这个 site/)
      assert.match(result.summary, /不一致/)
    })

    it('结果为空：failed', async () => {
      const result = await runWith(() => ({ sites: [] }))
      assert.equal(result.status, STATUS.failed)
    })

    it('某个 site 带 error：failed，其余 site 的改动列在 actions 中', async () => {
      const result = await runWith(() => ({
        sites: [added('a.com'), { domain: 'b.com', existed: false, created: false, error: 'x' }],
      }))
      assert.equal(result.status, STATUS.failed)
      assert.match(result.summary, /b\.com：x/)
      assert.equal(result.actions[0], 'a.com：已启用属性 device')
    })

    it('逐个对上：done', async () => {
      const result = await runWith(() => ({ sites: [added('b.com'), added('a.com')] }))
      assert.equal(result.status, STATUS.done)
      assert.deepEqual(result.actions, ['a.com：已启用属性 device', 'b.com：已启用属性 device'])
    })
  })

  it('SSH 参数无效时阻塞，不调用 SSH', async () => {
    const { exec, calls } = fakeExec({})
    const { ctx } = makeCtx({
      exec,
      env: { GROWTH_PLAUSIBLE_SSH: '-oProxyCommand=evil' },
      targets: targetsWith({ staging: { PLAUSIBLE_DOMAIN: 'demo-staging' } }),
    })
    const result = await plausibleStep.run(ctx, 'staging')
    assert.equal(result.status, STATUS.blocked)
    assert.equal(calls.length, 0)
  })
})
