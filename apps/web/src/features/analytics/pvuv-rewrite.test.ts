import { describe, expect, it } from 'vitest'
import {
  looksLikeAddress,
  rewritePvuvPath,
  rewritePvuvReport,
  rewritePvuvUrl,
} from './pvuv-rewrite.ts'

const origin = 'https://arcanumber.com'
const options = { origin }
const FAKE = 'FAKE-TOKEN-0001'
const FAKE_ID = '00000000-0000-7000-8000-00000000f00d'

/** 与 f.js `w()` 相同的事件形态（访客标识用占位值） */
function event(fields: Record<string, unknown>) {
  return {
    s: 'site',
    e: 'pageview',
    vid: 'v',
    sid: 's',
    sw: 1,
    sh: 1,
    lang: 'en',
    ts: 1,
    ...fields,
  }
}

function base64url(text: string) {
  return Buffer.from(text).toString('base64url')
}

describe('rewritePvuvUrl', () => {
  it('本站地址只留路径与 utm_*，丢掉其他查询参数与 hash', () => {
    expect(rewritePvuvUrl(`${origin}/reset-password?token=${FAKE}`, options)).toBe(
      `${origin}/reset-password`,
    )
    expect(
      rewritePvuvUrl(
        `${origin}/zh-hant/login?redirect=%2Faccept-invitation%3Fid%3D${FAKE_ID}`,
        options,
      ),
    ).toBe(`${origin}/zh-hant/login`)
    expect(
      rewritePvuvUrl(
        `${origin}/pricing?utm_source=x&utm_campaign=y&email=a%40b.c#r=${FAKE}`,
        options,
      ),
    ).toBe(`${origin}/pricing?utm_source=x&utm_campaign=y`)
  })

  it('外站地址只留 origin；非 http(s)、无法解析与过长的地址返回 null', () => {
    expect(rewritePvuvUrl(`https://mail.example.com/inbox?token=${FAKE}`, options)).toBe(
      'https://mail.example.com',
    )
    expect(rewritePvuvUrl(`https://ganjiday.com/s/a/${FAKE}`, options)).toBe('https://ganjiday.com')
    expect(rewritePvuvUrl('javascript:alert(1)', options)).toBeNull()
    expect(rewritePvuvUrl('http://[bad', options)).toBeNull()
    expect(rewritePvuvUrl(`${origin}/${'a'.repeat(3000)}`, options)).toBeNull()
    expect(rewritePvuvUrl(42, options)).toBeNull()
  })

  it('站内路径保持路径形式；协议相对地址按外站处理', () => {
    expect(rewritePvuvUrl(`/s/reading/${FAKE}?x=1`, options)).toBe('/s/reading/:token')
    expect(rewritePvuvUrl(`//evil.example/${FAKE}`, options)).toBe('https://evil.example')
  })
})

describe('rewritePvuvPath', () => {
  it('应用区只留前缀，分享页折叠令牌，UUID 与长串不透明标识折叠', () => {
    expect(rewritePvuvPath('/admin/users/abc')).toBe('/admin')
    expect(rewritePvuvPath('/app/personal/billing-return')).toBe('/app')
    expect(rewritePvuvPath('/account')).toBe('/account')
    expect(rewritePvuvPath(`/s/sample/${FAKE}`)).toBe('/s/sample/:token')
    expect(rewritePvuvPath(`/zh-hant/s/sample/${FAKE}`)).toBe('/zh-hant/s/sample/:token')
    expect(rewritePvuvPath(`/ko/s/sample/${FAKE}/x`)).toBe('/ko/s/sample/:token')
    expect(rewritePvuvPath(`/x/${FAKE_ID}`)).toBe('/x/:token')
    expect(rewritePvuvPath('/x/AbCdEf0123456789xyzQ')).toBe('/x/:token')
    // 普通内容路径不变
    expect(rewritePvuvPath('/blog/what-does-life-path-number-7-mean')).toBe(
      '/blog/what-does-life-path-number-7-mean',
    )
    expect(rewritePvuvPath('/apple')).toBe('/apple')
    const bazi = `/zh-hant/${encodeURIComponent('八字排盤')}`
    expect(rewritePvuvPath(bazi)).toBe(bazi)
  })
})

describe('looksLikeAddress', () => {
  it('带协议、协议相对、以 / 开头、含 :// 或 /…?…= 的值算地址', () => {
    for (const value of [
      'https://a.b',
      'http:x',
      '//a.b',
      '/p?q=1',
      '/s/a/b',
      'data:text/plain,1',
      'failed https://a.b/x',
      'see form@/reset?token=1',
    ])
      expect(looksLikeAddress(value)).toBe(true)
    for (const value of ['en-US', '12:30', 'desktop', 'TypeError: x', 'Asia/Taipei', 1, null])
      expect(looksLikeAddress(value)).toBe(false)
  })
})

describe('rewritePvuvReport', () => {
  it('页面浏览：u、r 与 first-touch 的 r 都改写', () => {
    const body = JSON.stringify(
      event({
        u: `${origin}/?utm_source=news`,
        r: `${origin}/reset-password?token=${FAKE}`,
        ft: { s: 'news', r: `${origin}/accept-invitation?id=${FAKE_ID}` },
      }),
    )
    const out = rewritePvuvReport(body, options)
    expect(out).not.toBeNull()
    expect(out).not.toContain(FAKE)
    expect(out).not.toContain(FAKE_ID)
    expect(JSON.parse(out as string)).toMatchObject({
      u: `${origin}/?utm_source=news`,
      r: `${origin}/reset-password`,
      ft: { s: 'news', r: `${origin}/accept-invitation` },
    })
  })

  it('批量数组逐个改写；任何一项不合法时整个请求丢弃', () => {
    const ok = rewritePvuvReport(
      JSON.stringify([
        event({ e: 'page_leave', u: `${origin}/s/sample/${FAKE}` }),
        event({ u: `${origin}/`, r: `${origin}/s/sample/${FAKE}` }),
      ]),
      options,
    )
    expect(ok).not.toContain(FAKE)
    expect(JSON.parse(ok as string)).toHaveLength(2)
    expect(rewritePvuvReport(JSON.stringify([event({}), { e: 'x' }]), options)).toBeNull()
    expect(rewritePvuvReport('[]', options)).toBeNull()
  })

  it('应用区、账户与后台带查询串的地址作为 referrer 时只留前缀', () => {
    for (const path of [
      `/app/personal/billing-return?provider=paypal&token=${FAKE}`,
      `/admin/users?q=someone%40example.com&id=${FAKE_ID}`,
      `/account?tab=security#${FAKE}`,
    ]) {
      const out = rewritePvuvReport(
        JSON.stringify(event({ u: `${origin}/`, r: `${origin}${path}` })),
        options,
      )
      expect(out).not.toContain(FAKE)
      expect(out).not.toContain(FAKE_ID)
      expect(out).not.toContain('example.com&')
      expect(out).not.toContain('someone')
      expect(JSON.parse(out as string).r).toMatch(
        /^https:\/\/arcanumber\.com\/(app|admin|account)$/,
      )
    }
  })

  it('自定义事件属性：列出的地址键（landing_path、href 等）改写，普通值保留', () => {
    const out = rewritePvuvReport(
      JSON.stringify(
        event({
          e: 'tool_submit',
          u: `${origin}/numerology-calculator?unlock=${FAKE}`,
          p: {
            tool: 'bazi',
            landing_path: `/reset-password?token=${FAKE}`,
            href: `https://partner.example/x?token=${FAKE}`,
            nested: { n: 1 },
          },
        }),
      ),
      options,
    )
    expect(out).not.toContain(FAKE)
    expect(JSON.parse(out as string).p).toEqual({
      tool: 'bazi',
      landing_path: '/reset-password',
      href: 'https://partner.example',
      nested: { n: 1 },
    })
  })

  it('f.js 的指标字段（时长、点击摘要、错误、Web Vitals、信号）原样保留', () => {
    const body = JSON.stringify(
      event({
        e: 'page_leave',
        u: `${origin}/pricing`,
        d: 1200,
        sd: 40,
        er: 1,
        wv: { lcp: 900, cls: 0.01 },
        x: { x1: 1, x5: 'America/Argentina/Buenos_Aires' },
        p: {
          ck: [{ s: 'a.nav|Pricing', n: 2 }],
          err: [{ m: 'TypeError: x is undefined (client.js:12)', n: 1 }],
          mm: [1, 2, 3],
        },
      }),
    )
    expect(JSON.parse(rewritePvuvReport(body, options) as string)).toEqual(JSON.parse(body))
  })

  it('#r= 分享片段与 ?unlock= / &checkout= 携带的出生数据不出现在任何字段', () => {
    const birth = {
      birthDate: '1987-06-05',
      birthTime: '04:32',
      gender: 'female',
      calendar: 'lunar',
    }
    const share = base64url(JSON.stringify(birth))
    const unlock = `${base64url(JSON.stringify({ v: 1, kind: 'bazi', share: birth, returnTo: '/八字', exp: 1 }))}.FAKESIG`
    const body = JSON.stringify([
      event({ u: `${origin}/numerology-calculator#r=${share}` }),
      event({
        e: 'page_leave',
        u: `${origin}/numerology-calculator?unlock=${unlock}&checkout=success`,
        r: `${origin}/numerology-calculator#r=${share}`,
      }),
      event({
        e: 'unlock_click',
        u: `${origin}/numerology-calculator?unlock=${unlock}`,
        p: { landing_path: `/numerology-calculator?unlock=${unlock}#r=${share}` },
        ft: { r: `${origin}/numerology-calculator#r=${share}` },
      }),
    ])
    const out = rewritePvuvReport(body, options) as string
    expect(out).not.toBeNull()
    for (const secret of [
      share,
      unlock,
      'FAKESIG',
      'checkout',
      '?unlock=',
      '#r=',
      ...Object.values(birth),
    ])
      expect(out).not.toContain(secret)
  })

  it('列表之外任何位置出现地址类值时整个请求丢弃', () => {
    for (const fields of [
      { loc: `${origin}/?token=${FAKE}` },
      { meta: { a: { b: `/x?t=${FAKE}` } } },
      { lang: `/x?token=${FAKE}` },
      { x: { x8: 1, x9: `https://a.b/?${FAKE}` } },
      { p: { other: `/s/sample/${FAKE}` } },
      { p: { err: [{ m: `failed ${origin}/reset-password?token=${FAKE}`, n: 1 }] } },
      { p: { nested: { deep: `https://x.example/?t=${FAKE}` } } },
    ])
      expect(
        rewritePvuvReport(JSON.stringify(event({ u: `${origin}/`, ...fields })), options),
      ).toBeNull()
    // 列表可由调用方收窄：未列出的 p.href 同样触发丢弃
    expect(
      rewritePvuvReport(
        JSON.stringify(event({ u: `${origin}/`, p: { href: 'https://partner.example/' } })),
        { origin, urlFields: ['u', 'r'] },
      ),
    ).toBeNull()
    expect(
      JSON.parse(
        rewritePvuvReport(
          JSON.stringify(event({ u: `${origin}/`, newMetric: 3 })),
          options,
        ) as string,
      ),
    ).toMatchObject({ newMetric: 3 })
  })

  it('多站主机都算本站，保留脱敏路径；令牌路径模式与语言前缀可配置', () => {
    const multi = {
      origin,
      hosts: ['arcanumber.com', 'ganjiday.com'],
      locales: ['en', 'zh-Hant'],
      tokenPaths: ['/s/:type/:token', '/files/:token'],
    }
    const out = JSON.parse(
      rewritePvuvReport(
        JSON.stringify(
          event({
            u: `${origin}/files/${FAKE}?x=1`,
            r: `https://ganjiday.com/zh-hant/s/sample/${FAKE}#a`,
          }),
        ),
        multi,
      ) as string,
    )
    expect(out).toMatchObject({
      u: `${origin}/files/:token`,
      r: 'https://ganjiday.com/zh-hant/s/sample/:token',
    })
    expect(
      rewritePvuvUrl(`${origin}/pricing?ref=x&utm_source=a`, { origin, keptQueryParams: ['ref'] }),
    ).toBe(`${origin}/pricing?ref=x`)
  })

  it('正文不是字符串、不是 JSON 或结构不符时返回 null', () => {
    for (const body of [
      null,
      1,
      {},
      'not json',
      '"str"',
      '1',
      'null',
      JSON.stringify({ e: 'pageview' }),
    ])
      expect(rewritePvuvReport(body, options)).toBeNull()
    expect(rewritePvuvReport(JSON.stringify([1]), options)).toBeNull()
    expect(rewritePvuvReport(JSON.stringify(Array(101).fill(event({}))), options)).toBeNull()
  })
})
