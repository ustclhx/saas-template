import { describe, expect, it } from 'vitest'
import { indexNowKeyFile, indexNowKeyResponse, requestLogPath } from './indexnow-key.ts'

const KEY = 'fake0key0for0tests0Abcd'
const OTHER = 'other-site-fake-key-0002'
const ENV = { INDEXNOW_KEY: KEY, INDEXNOW_KEYS: `two.example=${OTHER}` }
const config = (enabled: boolean) =>
  ({ marketing: { enabled } }) as Parameters<typeof indexNowKeyFile>[1]
const get = (path: string, { env = ENV as object, host = 'one.example', method = 'GET' } = {}) =>
  indexNowKeyFile(new Request(`https://${host}${path}`, { method }), config(true), env)

describe('IndexNow 密钥文件', () => {
  it('/<密钥>.txt 与 /indexnow.txt 返回纯文本密钥；HEAD 没有正文', async () => {
    for (const response of [
      get(`/${KEY}.txt`),
      indexNowKeyResponse(new Request('https://one.example/indexnow.txt'), ENV),
    ]) {
      expect(response?.status).toBe(200)
      expect(response?.headers.get('content-type')).toBe('text/plain; charset=utf-8')
      expect(await response?.text()).toBe(KEY)
    }
    const head = get(`/${KEY}.txt`, { method: 'HEAD' })
    expect(head?.status).toBe(200)
    expect(await head?.text()).toBe('')
  })

  it('多站点各用各的密钥，拿别站的密钥访问不算', async () => {
    expect(await get(`/${OTHER}.txt`, { host: 'two.example' })?.text()).toBe(OTHER)
    expect(get(`/${KEY}.txt`, { host: 'two.example' })).toBeNull()
    expect(get(`/${OTHER}.txt`)).toBeNull()
    const legacy = indexNowKeyResponse(new Request('https://two.example/indexnow.txt'), ENV)
    expect(await legacy.text()).toBe(OTHER)
  })

  it('不匹配、大小写或编码变体、语言前缀、其他方法、未配置、营销站关闭：交给后续的 404', () => {
    const encoded = `/%${KEY.charCodeAt(0).toString(16)}${KEY.slice(1)}.txt`
    for (const path of [
      '/0123456789.txt',
      `/${KEY.toUpperCase()}.txt`,
      encoded,
      `/zh/${KEY}.txt`,
      `/${KEY}.txt/`,
      '/robots.txt',
      '/.txt',
    ])
      expect(get(path), path).toBeNull()
    expect(get(`/${KEY}.txt`, { method: 'POST' })).toBeNull()
    expect(get(`/${KEY}.txt`, { env: {} })).toBeNull()
    expect(get('/undefined.txt', { env: {} })).toBeNull()
    expect(
      indexNowKeyFile(new Request(`https://one.example/${KEY}.txt`), config(false), ENV),
    ).toBeNull()
    expect(indexNowKeyResponse(new Request('https://one.example/indexnow.txt'), {}).status).toBe(
      404,
    )
  })
})

it('日志路径：密钥文件地址及其变体只记模板，固定地址与其他路径原样', () => {
  for (const path of [
    `/${KEY}.txt`,
    `/${KEY}.txt/`,
    `/zh/${KEY}.TXT`,
    `/${KEY}%2etxt`,
    `/%66${KEY.slice(1)}.txt`,
    '/0123456789.txt',
  ])
    expect(requestLogPath(path), path).toBe('/{key}.txt')
  for (const path of [
    '/',
    '/robots.txt',
    '/llms.txt',
    '/indexnow.txt',
    '/sitemap.xml',
    '/blog/a',
    '/%zz',
  ])
    expect(requestLogPath(path)).toBe(path)
})
