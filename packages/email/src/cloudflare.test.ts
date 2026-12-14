import { describe, expect, it, vi } from 'vitest'
import { type CloudflareSendEmailBinding, createCloudflareEmailSender } from './cloudflare.ts'
import { type EmailMessage, EmailSendError } from './sender.ts'

const message: EmailMessage = {
  to: 'ada@example.com',
  subject: 'Fixture subject',
  html: '<p>Hi</p>',
  text: 'Hi',
}

function binding(result: { messageId: string } | unknown | Error) {
  return {
    send: vi.fn<CloudflareSendEmailBinding['send']>(async () => {
      if (result instanceof Error) throw result
      return result as { messageId: string }
    }),
  }
}

function codedError(code: string): Error {
  return Object.assign(new Error(`failed for ada@example.com (${code})`), { code })
}

async function sendError(promise: Promise<unknown>): Promise<EmailSendError> {
  const error = await promise.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(EmailSendError)
  return error as EmailSendError
}

describe('createCloudflareEmailSender', () => {
  it('sends through the binding and returns the messageId', async () => {
    const email = binding({ messageId: 'cf-msg-1' })
    const sender = createCloudflareEmailSender({
      binding: email,
      from: 'Acme <noreply@acme.test>',
      replyTo: 'support@acme.test',
    })

    await expect(sender.send({ ...message, idempotencyKey: 'msg-1' })).resolves.toEqual({
      id: 'cf-msg-1',
    })
    expect(email.send).toHaveBeenCalledOnce()
    expect(email.send.mock.calls[0]?.[0]).toEqual({
      from: { email: 'noreply@acme.test', name: 'Acme' },
      to: 'ada@example.com',
      subject: 'Fixture subject',
      html: '<p>Hi</p>',
      text: 'Hi',
      replyTo: 'support@acme.test',
    })
  })

  it('passes a bare from address as is and lets the message override reply-to', async () => {
    const email = binding({ messageId: 'cf-msg-2' })
    const sender = createCloudflareEmailSender({ binding: email, from: 'noreply@acme.test' })

    await sender.send({ ...message, to: ['a@example.com', 'b@example.com'] })
    await sender.send({ ...message, replyTo: 'owner@example.com' })

    const first = email.send.mock.calls[0]?.[0]
    expect(first?.from).toBe('noreply@acme.test')
    expect(first?.to).toEqual(['a@example.com', 'b@example.com'])
    expect(first).not.toHaveProperty('replyTo')
    expect(first).not.toHaveProperty('headers')
    expect(email.send.mock.calls[1]?.[0]?.replyTo).toBe('owner@example.com')
  })

  it('accepts dots inside the local part', async () => {
    const email = binding({ messageId: 'cf-msg-dot' })
    const sender = createCloudflareEmailSender({ binding: email, from: 'first.last@acme.test' })
    await sender.send(message)
    expect(email.send.mock.calls[0]?.[0]?.from).toBe('first.last@acme.test')
  })

  it('parses a quoted display name', async () => {
    const email = binding({ messageId: 'cf-msg-3' })
    const sender = createCloudflareEmailSender({
      binding: email,
      from: '"Acme, Inc" <noreply@acme.test>',
    })
    await sender.send(message)
    expect(email.send.mock.calls[0]?.[0]?.from).toEqual({
      email: 'noreply@acme.test',
      name: 'Acme, Inc',
    })
  })

  it.each([
    'not-an-address',
    'Acme <noreply>',
    'Acme noreply@acme.test>',
    'Acme <noreply@acme.test>\r\nBcc: x@y.test',
    '\nnoreply@acme.test',
    'sender@example.test,',
    'a@example.test, b@example.test',
    'Wrong < Broken <sender@example.test>',
    'Acme <sender@example.test>>',
    '.sender@example.test',
    'sender.@example.test',
    'first..last@example.test',
    'Acme <first..last@example.test>',
  ])('rejects malformed from %j', (from) => {
    expect(() => createCloudflareEmailSender({ binding: binding({}), from })).toThrow(TypeError)
  })

  it('forwards List-Unsubscribe headers and rejects line breaks', async () => {
    const email = binding({ messageId: 'cf-msg-4' })
    const sender = createCloudflareEmailSender({ binding: email, from: 'noreply@acme.test' })
    const headers = {
      'List-Unsubscribe': '<https://acme.test/u?t=1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    }

    await sender.send({ ...message, headers })
    expect(email.send.mock.calls[0]?.[0]?.headers).toEqual(headers)

    await expect(
      sender.send({ ...message, headers: { 'List-Unsubscribe': '<https://a>\r\nBcc: x@y.test' } }),
    ).rejects.toThrow(TypeError)
    expect(email.send).toHaveBeenCalledOnce()
  })

  it.each(['E_RATE_LIMIT_EXCEEDED', 'E_INTERNAL_SERVER_ERROR', 'E_EMAIL_SENDING_NOT_READY'])(
    'marks %s as retryable without leaking the recipient',
    async (code) => {
      const sender = createCloudflareEmailSender({
        binding: binding(codedError(code)),
        from: 'noreply@acme.test',
      })
      const error = await sendError(sender.send(message))
      expect(error.retryable).toBe(true)
      expect(error.message).toBe(`Cloudflare email ${code}`)
      expect(error.cause).toBeUndefined()
    },
  )

  it.each([
    'E_DAILY_LIMIT_EXCEEDED',
    'E_SENDER_DOMAIN_NOT_AVAILABLE',
    'E_RECIPIENT_SUPPRESSED',
    'E_VALIDATION_ERROR',
    'E_HEADER_NOT_ALLOWED',
  ])('marks %s as not retryable', async (code) => {
    const sender = createCloudflareEmailSender({
      binding: binding(codedError(code)),
      from: 'noreply@acme.test',
    })
    const error = await sendError(sender.send(message))
    expect(error.retryable).toBe(false)
    expect(error.message).toBe(`Cloudflare email ${code}`)
    expect(error.message).not.toContain('ada@example.com')
  })

  it('does not retry unknown string codes and writes a fixed code', async () => {
    const sender = createCloudflareEmailSender({
      binding: binding(codedError('UNKNOWN_TEST_CODE ada@example.com')),
      from: 'noreply@acme.test',
    })
    const error = await sendError(sender.send(message))
    expect(error.retryable).toBe(false)
    expect(error.message).toBe('Cloudflare email E_UNKNOWN')
  })

  it.each([
    ['coded', codedError('E_RECIPIENT_SUPPRESSED')],
    ['runtime', new Error('failed sending <p>Hi</p> to ada@example.com')],
    ['type', new TypeError('bad message for ada@example.com: <p>Hi</p>')],
  ])('reports %s failures without the recipient or body anywhere in the error', async (_, raw) => {
    const sender = createCloudflareEmailSender({ binding: binding(raw), from: 'noreply@acme.test' })
    const error = await sendError(sender.send(message))
    // 观测入口（Sentry 的 LinkedErrors）会沿 cause 链上报，固定摘要不得挂原始错误
    expect(error.cause).toBeUndefined()
    const seen = [String(error), error.stack, JSON.stringify(error)].join('\n')
    expect(seen).not.toContain('ada@example.com')
    expect(seen).not.toContain('<p>Hi</p>')
  })

  it('retries runtime failures without a code but not malformed arguments', async () => {
    const network = createCloudflareEmailSender({
      binding: binding(new Error('network connection lost')),
      from: 'noreply@acme.test',
    })
    expect((await sendError(network.send(message))).retryable).toBe(true)

    const malformed = createCloudflareEmailSender({
      binding: binding(new TypeError('missing recipient')),
      from: 'noreply@acme.test',
    })
    expect((await sendError(malformed.send(message))).retryable).toBe(false)
  })

  it('treats a result without messageId as a non-retryable failure', async () => {
    const sender = createCloudflareEmailSender({ binding: binding({}), from: 'noreply@acme.test' })
    const error = await sendError(sender.send(message))
    expect(error.retryable).toBe(false)
  })
})
