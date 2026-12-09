import { describe, expect, it } from 'vitest'
import {
  isSensitiveKey,
  REDACTED,
  redact,
  redactConnectionText,
  redactConsoleOutput,
} from './redact.ts'

describe('redact', () => {
  it('removes credentials and conversation content from an error event', () => {
    const request = new Request('https://app.test/api/ai/chat?token=abc', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sk-live-secret',
        Cookie: 'session=s3cr3t',
        'content-type': 'application/json',
      },
    })
    const event = {
      event: 'ai.chat.failed',
      request,
      headers: new Headers({ authorization: 'Bearer abc', 'x-trace': 'kept' }),
      body: {
        email: 'a@example.com',
        password: 'hunter2',
        newPassword: 'hunter3',
        message: { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'my secret plan' }] },
        messages: [{ role: 'user', content: 'previous turn' }],
        prompt: 'summarize my diary',
      },
      error: Object.assign(new Error('upstream failed'), { apiKey: 'sk-provider' }),
      usage: { inputTokens: 12, outputTokens: 34 },
    }

    const result = redact(event) as Record<string, Record<string, unknown>>
    const text = JSON.stringify(result)
    for (const secret of [
      'sk-live-secret',
      's3cr3t',
      'Bearer abc',
      'hunter2',
      'hunter3',
      'my secret plan',
      'previous turn',
      'summarize my diary',
      'token=abc',
    ]) {
      expect(text).not.toContain(secret)
    }
    expect(result.request).toEqual({
      method: 'POST',
      url: 'https://app.test/api/ai/chat',
      headers: { authorization: REDACTED, cookie: REDACTED, 'content-type': 'application/json' },
    })
    expect(result.headers).toEqual({ authorization: REDACTED, 'x-trace': 'kept' })
    expect(result.body?.message).toEqual({ id: 'm1', role: 'user', parts: REDACTED })
    expect(result.body?.messages).toBe(REDACTED)
    expect(result.body?.prompt).toBe(REDACTED)
    expect(result.error).toMatchObject({ name: 'Error', message: 'upstream failed' })
    // 计量字段不是令牌
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 34 })
    // 不修改入参
    expect(event.body.password).toBe('hunter2')
  })

  it('matches key names case-insensitively, ignoring separators and known suffixes', () => {
    for (const key of ['Authorization', 'set-cookie', 'api_key', 'accessToken', 'client_secret'])
      expect(isSensitiveKey(key)).toBe(true)
    for (const key of ['outputTokens', 'contentType', 'messageId', 'idempotencyKey'])
      expect(isSensitiveKey(key)).toBe(false)
  })

  it('handles cycles, deep nesting and non-JSON values', () => {
    const cyclic: Record<string, unknown> = { id: 1 }
    cyclic.self = cyclic
    let deep: Record<string, unknown> = { leaf: true }
    for (let i = 0; i < 20; i++) deep = { deep }
    expect(redact(cyclic)).toEqual({ id: 1, self: '[Circular]' })
    expect(JSON.stringify(redact(deep))).toContain('[Truncated]')
    expect(redact({ n: 10n, at: new Date(0) })).toEqual({ n: '10', at: '1970-01-01T00:00:00.000Z' })
  })
})

it('运营通知密钥的普通与 setting 键名均被脱敏', () => {
  const value = {
    telegramBotToken: 'telegram-secret',
    discordWebhookUrl: 'discord-secret',
    'operations.telegramBotToken': 'telegram-secret',
    'operations.discordWebhookUrl': 'discord-secret',
    'operations.webhookUrl': 'webhook-secret',
    'operations.webhookSecret': 'webhook-secret',
  }
  expect(JSON.stringify(redact(value))).not.toMatch(/telegram-secret|discord-secret|webhook-secret/)
  expect(Object.values(redact(value) as Record<string, unknown>)).toEqual(Array(6).fill(REDACTED))
})

describe('redactConnectionText', () => {
  const secret = 'Fict1onalPass'
  const host = 'db-secret.internal.example'
  it.each([
    [`postgres://app:${secret}@${host}:5432/app`],
    [`postgresql://app:${secret}@${host}/app?sslmode=require`],
    [`postgres://${host}/app?sslmode=require&secret=${secret}`],
    [`password=${secret} host=${host} dbname=app`],
    [`PGPASSWORD=${secret} psql -h x`],
    [`connect app:${secret}@${host} failed`],
    [`connection to server at "${host}" (10.0.0.8), port 5432 failed: refused`],
    [`hostaddr=${host}`],
    // 大写或混写的协议名与参数名、短口令
    [`POSTGRES://app:x@${host}/app`],
    [`PostgreSQL://app:${secret}@${host}/app`],
    [`postgreSQL://${host}/app?Password=${secret}`],
    [`PASSWORD = ${secret}`],
    [`pgpassword=${secret}`],
    [`HOST=${host} HostAddr=${host}`],
    [`Connection to server at "${host}" (10.0.0.8), port 5432 failed: refused`],
  ])('遮挡连接信息：%s', (input) => {
    const output = redactConnectionText(input)
    expect(output).not.toContain(secret)
    expect(output).not.toContain(host)
    expect(output).not.toBe(input)
  })
  it('短口令（1–2 个字符）的「用户名:口令@主机」也遮', () => {
    for (const short of ['a', 'ab']) {
      const output = redactConnectionText(`login app:${short}@${host} failed`)
      expect(output).not.toContain(`:${short}@`)
      expect(output).not.toContain(host)
    }
  })
  it('负责人定的规则样例：大小写、短口令、等号两边空格都遮', () => {
    const cases: [string, string[]][] = [
      ['POSTGRES://u:ab@h/db', ['u:ab@', 'h/db']],
      ['PostgreSQL://reader:x@db.host/x', ['reader:x@', 'db.host']],
      ['error u:p1@db.neon.tech', ['p1@', 'db.neon.tech']],
      ['PASSWORD=zz Host=db.x pgpassword=q HOSTADDR=1.2.3.4', ['zz', 'db.x', '=q', '1.2.3.4']],
      [
        'PASSWORD = zz Host = db.x pgpassword = q HOSTADDR = 1.2.3.4',
        [' zz', 'db.x', '= q', '1.2.3.4'],
      ],
    ]
    for (const [input, leaks] of cases) {
      const output = redactConnectionText(input)
      for (const leak of leaks) expect(output, input).not.toContain(leak)
      expect(output).toContain(REDACTED)
    }
  })
  it('口令里有单引号时连接串整段遮掉，不在引号处截断露出后半段和主机', () => {
    for (const input of [
      "dsn postgres://app:ab'cd@db.internal.example/prod end",
      "PostgreSQL://reader:'x'y@db.host/x",
      "url='postgresql://u:p'q@h.example/db'",
      "login app:pa'ss@db.neon.tech failed",
    ]) {
      const output = redactConnectionText(input)
      for (const leaked of [
        'cd@',
        'db.internal.example',
        'db.host',
        'h.example',
        'db.neon.tech',
        "'y@",
        'q@',
      ])
        expect(output).not.toContain(leaked)
      expect(output).toContain('[REDACTED]')
    }
  })

  it('关键字格式里引号包住的口令（含转义引号和空格）整段遮住', () => {
    for (const [input, leaked] of [
      ["host=db password='ab\\'cd' dbname=x", "cd'"],
      ["PASSWORD = 'with space\\'quote tail' user=app", 'tail'],
      ["pgpassword='p\\'q' sslmode=require", "q'"],
      ["password=ab'cd dbname=x", 'cd'],
      ["password='ab\\'c postgres://x d' dbname=x", 'ab'],
    ] as const) {
      const output = redactConnectionText(input)
      expect(output).toContain('[REDACTED]')
      expect(output).not.toContain(leaked)
    }
    expect(redactConnectionText("password='ab\\'cd' dbname=x")).toBe('password=[REDACTED] dbname=x')
    // 引号里的口令含 postgres:// 字样时也整段遮住（引号规则须先于网址规则）
    expect(redactConnectionText("password='ab\\'c postgres://x' dbname=x")).toBe(
      'password=[REDACTED] dbname=x',
    )
    expect(redactConnectionText("password='ab\\'c postgres://x d' dbname=x")).toBe(
      'password=[REDACTED] dbname=x',
    )
  })

  it('时间、时间戳、URL 端口这类带冒号的普通文字不误遮', () => {
    for (const plain of [
      '12:30',
      'started at 12:30, done at 13:05',
      '2026-12-06T12:30:00.000Z',
      'https://example.com:8080/path',
      'ratio 3:2 for user@example.com',
    ])
      expect(redactConnectionText(plain)).toBe(plain)
  })
  it('普通文字原样保留', () => {
    expect(redactConnectionText('Synced 5 live Stripe price mappings.')).toBe(
      'Synced 5 live Stripe price mappings.',
    )
  })
  it('控制台的字符串、错误对象和其他值都过遮挡；还原后恢复原方法', () => {
    const lines: string[] = []
    const target = {
      log: (...args: unknown[]) => lines.push(args.join(' ')),
      info: (...args: unknown[]) => lines.push(args.join(' ')),
      warn: (...args: unknown[]) => lines.push(args.join(' ')),
      error: (...args: unknown[]) => lines.push(args.join(' ')),
      debug: (...args: unknown[]) => lines.push(args.join(' ')),
    }
    const original = target.log
    const restore = redactConsoleOutput(target)
    target.log(`url postgres://app:${secret}@${host}/app`)
    target.error(new Error(`failed for app:${secret}@${host}`))
    target.warn({ url: `postgres://app:${secret}@${host}/app` })
    expect(lines.join('\n')).not.toContain(secret)
    expect(lines.join('\n')).not.toContain(host)
    restore()
    expect(target.log).toBe(original)
  })
})
