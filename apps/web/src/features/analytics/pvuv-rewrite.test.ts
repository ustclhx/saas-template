import { analyticsPath } from '@saas/shared/analytics'
import { isPvuvBlockedPath, PVUV_SHARE_PATHS } from '@saas/shared/route-path'
import { describe, expect, it } from 'vitest'
import {
  looksLikeAddress,
  looksLikePersonalId,
  rewritePvuvPath,
  rewritePvuvReport,
  rewritePvuvSitePath,
  rewritePvuvUrl,
} from './pvuv-rewrite.ts'
import { PVUV_SENSITIVE_PATHS, pvuvPathAllowed } from './pvuv-url.ts'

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

function decodable(path: string) {
  try {
    decodeURIComponent(path)
    return true
  } catch {
    return false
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
    expect(rewritePvuvUrl(`/s/reading/${FAKE}?x=1`, options)).toBe('/s/:token')
    expect(rewritePvuvUrl(`//evil.example/${FAKE}`, options)).toBe('https://evil.example')
  })
})

describe('rewritePvuvPath', () => {
  it('应用区只留前缀，分享页折叠令牌，UUID 与长串不透明标识折叠', () => {
    expect(rewritePvuvPath('/admin/users/abc')).toBe('/admin')
    expect(rewritePvuvPath('/app/personal/billing-return')).toBe('/app')
    expect(rewritePvuvPath('/account')).toBe('/account')
    expect(rewritePvuvPath(`/s/sample/${FAKE}`)).toBe('/s/:token')
    expect(rewritePvuvPath(`/zh-hant/s/sample/${FAKE}`)).toBe('/zh-hant/s/:token')
    expect(rewritePvuvPath(`/ko/s/sample/${FAKE}/x`)).toBe('/ko/s/:token')
    expect(rewritePvuvPath(`/x/${FAKE_ID}`)).toBe('/x/:token')
    expect(rewritePvuvPath('/x/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl')).toBe(
      '/x/:token',
    )
    expect(rewritePvuvPath(`/S/Sample/${FAKE}`)).toBe('/S/:token')
    expect(rewritePvuvPath('/share-card/sample/FakeShare-Token_00000001.png')).toBe(
      '/share-card/:token',
    )
    expect(rewritePvuvPath('/%73/sample/FakeShare-Token_00000001')).toBe('/%73/:token')
    expect(rewritePvuvPath('/zh/%73/sample/FakeShare-Token_00000001')).toBe('/zh/%73/:token')
    // 含空段（连续斜杠，开头或中间）的路径整条按敏感处理
    for (const path of [
      '//s/sample/FakeShare-Token_00000001',
      '//zh/s/sample/FakeShare-Token_00000001',
      '//share-card/sample/FakeShare-Token_00000001.png/',
      '/zh//app/fake-space/',
      '/s//FakeShare-Token_00000001',
      '/zh/s//FakeShare-Token_00000001',
      '//s/FakeShare-Token_00000001',
      '/share-card//FakeShare-Token_00000001.png/',
      '/blog//post',
      '/pricing//',
      '//',
    ])
      expect(rewritePvuvPath(path, { locales: ['zh'] }), path).toBe('/:token')
    // 结尾单个斜杠不算空段
    expect(rewritePvuvPath('/pricing/')).toBe('/pricing/')
    expect(rewritePvuvPath('/')).toBe('/')
    expect(rewritePvuvPath('/blog/tags/AI%2FML')).toBe('/blog/tags/AI%2FML')
    expect(rewritePvuvPath('/s/sample/FakeShare-Token_00000001/extra')).toBe('/s/:token')
    expect(rewritePvuvPath('/blog/s/sample/article')).toBe('/blog/s/sample/article')
    expect(rewritePvuvPath('/%61pp/fake-space')).toBe('/app')
    expect(rewritePvuvPath('/ZH/APP/fake-space/', { locales: ['en', 'zh'] })).toBe('/app')
    expect(rewritePvuvPath('/%ZZ/x')).toBe('/:token/x')
    expect(rewritePvuvPath('/u/jane@example.com/profile')).toBe('/u/:token/profile')
    // 路径段里单独的 @账号 同样折叠（查询参数里的单独 @handle 例外不适用于路径）
    expect(rewritePvuvPath('/u/@sample')).toBe('/u/:token')
    expect(rewritePvuvPath('/u/%40sample/posts')).toBe('/u/:token/posts')
    expect(rewritePvuvPath('/u/%EF%BC%A0sample')).toBe('/u/:token')
    expect(rewritePvuvPath('/zh/u/jane%40example.com', { locales: ['zh'] })).toBe('/zh/u/:token')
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
      `?token=${FAKE}`,
      `#r=${FAKE}`,
      `x #r=${FAKE}`,
      `arcanumber.com/s/x/${FAKE}`,
      `%2Freset-password%3Ftoken%3D${FAKE}`,
      `／reset-password？token＝${FAKE}`,
      `x\\arcanumber.com\\reset?token=${FAKE}`,
      `\u200b/reset?token=${FAKE}`,
    ])
      expect(looksLikeAddress(value)).toBe(true)
    // 含本站主机名
    expect(looksLikeAddress('see arcanumber page', ['arcanumber.com'])).toBe(false)
    expect(looksLikeAddress('open arcanumber.com now', ['arcanumber.com'])).toBe(true)
    for (const value of ['en-US', '12:30', 'desktop', 'TypeError: x', 'Asia/Taipei', 1, null])
      expect(looksLikeAddress(value)).toBe(false)
  })
})

describe('邮箱不外发', () => {
  const EMAILS = [
    'jane.doe+promo@example.com',
    'jane.doe%2Bpromo%40example.com',
    'JANE%40EXAMPLE.CO',
    'jane%2540example.com',
    'jane＠example.com',
    'jane%EF%BC%A0example.com',
    'jane%25EF%25BC%25A0example.com',
    'jane%40example%2Ecom',
    'jane@bücher.de',
    '@jane@mastodon.social',
    // 第 5 轮：6 层与 7 层编码（5 轮解不完）、中文句号域名、本地部分以 ! 或撇号结尾、有效编码紧邻畸形字节
    `jane%${'25'.repeat(5)}40example.com`,
    `jane%${'25'.repeat(6)}40example.com`,
    'jane@example。com',
    'jane!@example.com',
    "jane'@example.com",
    'jane%40%E0example.com',
    'jane%E0%40example.com',
    'jane%EF%BC%A0%FFexample.com',
  ]
  const leaked = (text: string) =>
    /jane|example|bücher|b%C3%BCcher|mastodon/i.test(text) || /%25(?:25)*40|%40/i.test(text)

  it('含 @（任意编码、全角）、编码未收敛或超长的值算可疑；普通值与单独的 @handle 不算', () => {
    for (const value of [...EMAILS, 'a@b', '@foo.bar', '@foo。bar', `%${'25'.repeat(8)}41`]) {
      expect(looksLikePersonalId(value)).toBe(true)
      expect(looksLikeAddress(value)).toBe(true)
    }
    expect(looksLikePersonalId('x'.repeat(2049))).toBe(true)
    for (const value of [
      'spring_sale',
      'launch-2026',
      '@handle',
      '@',
      'news letter',
      '100%',
      '%E0',
    ])
      expect(looksLikePersonalId(value)).toBe(false)
  })

  it('前导空格或零宽字符后的 @handle 不算单独账号：路径段、utm、ft.c 都剔除', () => {
    for (const value of [' @foo', '\u200b@foo']) {
      expect(looksLikePersonalId(value)).toBe(true)
      expect(looksLikeAddress(value)).toBe(true)
      const url = new URL(
        `${origin}/u/${encodeURIComponent(value)}/profile?utm_campaign=${encodeURIComponent(value)}&utm_source=news`,
      )
      expect(rewritePvuvPath(url.pathname)).toBe('/u/:token/profile')
      expect(rewritePvuvUrl(url.href, options)).toBe(`${origin}/u/:token/profile?utm_source=news`)
      const out = rewritePvuvReport(
        JSON.stringify(event({ u: url.href, ft: { s: 'news', c: value } })),
        options,
      )
      expect(JSON.parse(out as string)).toMatchObject({
        u: `${origin}/u/:token/profile?utm_source=news`,
        ft: { s: 'news' },
      })
      expect(JSON.parse(out as string).ft).not.toHaveProperty('c')
    }
    expect(looksLikePersonalId('@foo')).toBe(false)
    // 单独的 @账号 只在查询参数里保留；路径段里的一律折叠
    expect(rewritePvuvUrl(`${origin}/u/@foo?utm_campaign=@foo`, options)).toBe(
      `${origin}/u/:token?utm_campaign=%40foo`,
    )
  })

  it('32768 字符的首触与属性值在 50ms 内处理完，超长字段删除', () => {
    const long = [
      'a.'.repeat(16384),
      '%25'.repeat(10922),
      `${'a'.repeat(32760)}@b.com`,
      `${'/x?'.repeat(10922)}`,
    ]
    const body = JSON.stringify(
      event({
        e: 'share_click',
        u: `${origin}/?utm_source=news`,
        ft: { s: long[0], m: long[1], c: long[2], t: long[3] },
        p: { channel: 'x' },
      }),
    )
    const started = performance.now()
    const out = rewritePvuvReport(body, options)
    expect(performance.now() - started).toBeLessThan(50)
    expect(JSON.parse(out as string)).toMatchObject({ u: `${origin}/?utm_source=news`, ft: {} })
    expect(JSON.parse(out as string).ft).toEqual({})
  })

  it('浏览器序列化后的地址（new URL 的 href / pathname）：路径、utm、首触都不外发', () => {
    for (const email of EMAILS) {
      // 浏览器把全角＠、非 ASCII 字母在路径与查询串里编码成 %XX；百分号原样保留，形成多重编码
      const url = new URL(`${origin}/u/${email}/profile?utm_campaign=${email}&utm_source=news`)
      expect(rewritePvuvPath(url.pathname)).toBe('/u/:token/profile')
      const rewritten = rewritePvuvUrl(url.href, options)
      expect(rewritten).toBe(`${origin}/u/:token/profile?utm_source=news`)
      expect(leaked(rewritten as string)).toBe(false)
      const body = JSON.stringify(
        event({
          e: 'share_click',
          u: url.href,
          ft: { s: 'news', c: url.searchParams.get('utm_campaign'), r: url.href },
          p: { channel: 'x' },
        }),
      )
      const out = rewritePvuvReport(body, options)
      // 当前地址有无法解码的段（`%40%E0`）：与浏览器门禁一致，整条事件丢弃
      if (!decodable(url.pathname)) {
        expect(out, email).toBeNull()
        continue
      }
      expect(out).not.toBeNull()
      expect(leaked(out as string)).toBe(false)
      expect(JSON.parse(out as string)).toMatchObject({
        e: 'share_click',
        u: `${origin}/u/:token/profile?utm_source=news`,
        ft: { s: 'news', r: `${origin}/u/:token/profile?utm_source=news` },
      })
    }
    // 单独的 @账号 照常保留
    expect(rewritePvuvUrl(`${origin}/?utm_campaign=@headbop`, options)).toBe(
      `${origin}/?utm_campaign=%40headbop`,
    )
  })

  it('保留参数遇到邮箱整个丢掉，其他 utm 照常保留；路径段含邮箱折叠为 :token', () => {
    for (const email of EMAILS) {
      const out = rewritePvuvUrl(
        `${origin}/?utm_source=news&utm_campaign=${encodeURIComponent(email)}&utm_medium=social`,
        options,
      )
      expect(out).toBe(`${origin}/?utm_source=news&utm_medium=social`)
      // 地址里已编码的形式原样带进来
      expect(rewritePvuvUrl(`${origin}/?utm_campaign=${email}&utm_term=gif`, options)).toBe(
        `${origin}/?utm_term=gif`,
      )
    }
    expect(rewritePvuvPath('/u/jane@example.com/profile')).toBe('/u/:token/profile')
    expect(rewritePvuvPath('/u/jane%40example.com')).toBe('/u/:token')
  })

  it('页面浏览与 4 个漏斗事件：u 与 ft.c 都不含邮箱，事件保留，普通 utm 照常保留', () => {
    for (const email of EMAILS) {
      const events = [
        'pageview',
        'studio_export',
        'ai_tab_click',
        'share_click',
        'referral_copy',
      ].map((e) =>
        event({
          e,
          u: `${origin}/?utm_source=news&utm_campaign=${encodeURIComponent(email)}`,
          ft: { s: 'news', m: 'social', c: email, r: `${origin}/?utm_campaign=${email}` },
          ...(e === 'pageview' ? {} : { p: { channel: 'x' } }),
        }),
      )
      const drops: string[] = []
      const out = rewritePvuvReport(JSON.stringify(events), {
        origin,
        onDrop: (kind, path) => drops.push(`${kind}:${path}`),
      })
      expect(out).not.toBeNull()
      expect(leaked(out as string)).toBe(false)
      const parsed = JSON.parse(out as string) as { e: string; u: string; ft: object }[]
      expect(parsed.map((item) => item.e)).toEqual([
        'pageview',
        'studio_export',
        'ai_tab_click',
        'share_click',
        'referral_copy',
      ])
      for (const item of parsed) {
        expect(item.u).toBe(`${origin}/?utm_source=news`)
        expect(item.ft).toEqual({ s: 'news', m: 'social', r: `${origin}/` })
      }
      expect(drops).toContain('field:ft.c')
    }
  })

  it('普通 utm 值与首触字段原样保留', () => {
    const body = JSON.stringify(
      event({
        u: `${origin}/?utm_campaign=spring_sale&utm_source=news`,
        ft: { s: 'news', c: 'spring_sale' },
      }),
    )
    expect(JSON.parse(rewritePvuvReport(body, options) as string)).toMatchObject({
      u: `${origin}/?utm_source=news&utm_campaign=spring_sale`,
      ft: { s: 'news', c: 'spring_sale' },
    })
  })
})

describe('rewritePvuvPath 自定义令牌模式', () => {
  it('已编码的固定段与路径同一规范化后匹配', () => {
    const tokenPaths = ['/project%20share/:token', '/Files/:id']
    expect(rewritePvuvPath('/project%20share/SECRETshort', { tokenPaths })).toBe(
      '/project%20share/:token',
    )
    expect(rewritePvuvPath('/Project%20Share/SECRETshort', { tokenPaths })).toBe(
      '/Project%20Share/:token',
    )
    expect(rewritePvuvPath('/files/SECRETshort', { tokenPaths })).toBe('/files/:token')
    expect(rewritePvuvPath('/%66iles/SECRETshort', { tokenPaths })).toBe('/%66iles/:token')
    // 含空段的路径不再逐个对齐，整条按敏感处理（包括复核指出的两个例子）
    const invite = { tokenPaths: ['/invite/:mode/:token'], locales: ['en', 'zh'] }
    const via = { tokenPaths: ['/invite/:mode/:token/:via'], locales: ['en', 'zh'] }
    const modeFirst = { tokenPaths: ['/:mode/invite/:token'], locales: ['en', 'zh'] }
    for (const [path, opts] of [
      ['//invite/ShortSecret', modeFirst],
      ['/invite/Email/FirstValue//ShortSecret', via],
      ['/invite//ShortSecret', invite],
      ['/zh/invite//ShortSecret', invite],
      ['//invite/email/ShortSecret', invite],
      ['/zh//invite//ShortSecret', invite],
      ['//zh///invite//ShortSecret', invite],
      ['/invite//email/ShortSecret/link', via],
      ['/zh/invite//email/ShortSecret/link', via],
    ] as const)
      expect(rewritePvuvPath(path, opts), path).toBe('/:token')
    expect(rewritePvuvPath('/invite/email/ShortSecret', invite)).toBe('/invite/email/:token')
    expect(rewritePvuvPath('/zh/invite/email/ShortSecret', invite)).toBe('/zh/invite/email/:token')
    // 多个模式同时命中、长短匹配并存：令牌取并集，截断取最早的截断点
    const both = { tokenPaths: ['/invite/:mode/:token/:via', '/invite/:token'], locales: ['en'] }
    expect(rewritePvuvPath('/invite/SecretA/SecretB/link/tail', both)).toBe('/invite/:token')
    const nested = { tokenPaths: ['/invite/:mode/:token', '/invite/:mode/:via/:token'] }
    expect(rewritePvuvPath('/invite/email/SecretA/SecretB', nested)).toBe('/invite/email/:token')
    // 无法解码的固定段退回按原文小写比较（与 0.24.1 一致），令牌照样折叠
    expect(rewritePvuvPath('/%ZZ/SECRETshort', { tokenPaths: ['/%ZZ/:token'] })).toBe(
      '/:token/:token',
    )
  })

  it('固定段在原文或解码后（小写或大写）任一相等时命中，只多遮不少遮', () => {
    const sigma = { tokenPaths: ['/%41Σ/:token'], locales: ['zh'] }
    for (const path of [
      '/%41σ/ShortValue',
      '/%41Σ/ShortValue',
      '/aσ/ShortValue',
      '/AΣ/ShortValue',
      '/%61%CF%83/ShortValue',
      '/%41ς/ShortValue',
      '/zh/%41σ/ShortValue',
      '/ZH/%41σ/ShortValue/',
    ])
      expect(rewritePvuvPath(path, sigma), path).not.toContain('ShortValue')
    // 模式里未编码的 %：与路径的 `%25` 解码后相等
    expect(rewritePvuvPath('/100%25/ShortValue', { tokenPaths: ['/100%/:token'] })).toBe(
      '/100%25/:token',
    )
    expect(rewritePvuvPath('/%41b/ShortValue', sigma)).toBe('/%41b/ShortValue')
  })

  it('内置规则（应用区、敏感前缀）与自定义模式合并计算，任一边遮住或截掉的段都不出现', () => {
    const zh = { tokenPaths: ['/zh/:token/:mode'], locales: ['en', 'zh'] }
    // 自定义模式把第 2 段当令牌：应用区命中时它同样折叠，不能退化成露出该段的 `/app`
    for (const path of ['/zh/app/x', '/zh/APP/x/y', '/zh/%61pp/x', '/ZH/app/x/'])
      expect(rewritePvuvPath(path, zh), path).toBe('/:token')
    expect(rewritePvuvPath('/zh/s/SecretA/SecretB', zh)).toBe('/zh/:token/:token')
    expect(rewritePvuvPath('/zh/share-card/SecretA', zh)).toBe('/zh/:token/:token')
    // 没有自定义模式命中时与内置规则单独计算的结果相同
    expect(rewritePvuvPath('/en/app/x', zh)).toBe('/app')
    expect(rewritePvuvPath('/en/s/SecretA', zh)).toBe('/en/s/:token')
    const modeToken = { tokenPaths: ['/:mode/:token'], locales: ['en', 'zh'] }
    expect(rewritePvuvPath('/app/x', modeToken)).toBe('/app')
    expect(rewritePvuvPath('/s/SecretA', modeToken)).toBe('/s/:token')
    expect(rewritePvuvPath('/zh/app/x', modeToken)).toBe('/:token')
    expect(rewritePvuvPath('/zh/s/SecretA/SecretB', modeToken)).toBe('/zh/:token')
    // 自定义的应用区前缀同样参与合并
    const custom = { tokenPaths: ['/:token/settings'], appAreaPrefixes: ['/members/settings'] }
    expect(rewritePvuvPath('/members/settings/billing', custom)).toBe('/:token/settings')
  })
})

describe('rewritePvuvPath 令牌模式不比修复前更差', () => {
  /** 修复前（template-v0.24.1）的令牌模式匹配，原样照搬：按 split('/') 的原始位置，先原路径再跳过一段语言前缀，取第一个命中 */
  function before(path: string, tokenPaths: readonly string[], locales: readonly string[]) {
    const lower = path.toLowerCase()
    for (const prefix of ['/app', '/account', '/admin', '/api'])
      if (lower === prefix || lower.startsWith(`${prefix}/`)) return prefix
    const segments = path.split('/')
    const first = segments[1] ?? ''
    const localeLength = locales.some((locale) => locale.toLowerCase() === first.toLowerCase())
      ? 1
      : 0
    for (const skip of new Set([0, localeLength])) {
      for (const pattern of tokenPaths) {
        const parts = pattern.split('/').slice(1)
        const rest = segments.slice(1 + skip)
        if (rest.length < parts.length) continue
        const matched = parts.every(
          (part, index) =>
            part.startsWith(':') || part.toLowerCase() === rest[index]?.toLowerCase(),
        )
        if (!matched) continue
        const body = parts.map((part, index) =>
          part === ':token' || part === ':id' ? ':token' : (rest[index] ?? ''),
        )
        return [...segments.slice(0, 1 + skip), ...body].join('/')
      }
    }
    return path
  }

  it('修复前遮住或截掉的内容，现在一律不出现；含空段的路径整条折叠', () => {
    const locales = ['en', 'zh']
    const patterns = [
      ['/invite/:mode/:token'],
      ['/invite/:mode/:token/:via'],
      ['/:mode/invite/:token'],
      ['/invite/:token', '/invite/:mode/:token'],
      ['/invite/:mode/:token', '/invite/:token'],
      ['/invite/:mode/:token/:via', '/invite/:mode/:token'],
      ['/invite/:token', '/invite/:mode/:token/:via'],
      ['/invite/:mode/:token', '/invite/:mode/:via/:token'],
      // 与内置规则（应用区、敏感前缀）重叠的自定义模式
      ['/zh/:token/:mode'],
      ['/:mode/:token'],
      ['/app/:token'],
      ['/S/:token/:via'],
      // 大小写与编码变体的固定段
      ['/%41Σ/:token'],
      ['/INVITE/:token'],
    ]
    const paths = [
      // 没有空段
      '/invite/email/SecretA',
      '/INVITE/Email/SecretA',
      '/en/invite/email/SecretA/',
      '/invite/SecretA/SecretB/SecretT',
      '/invite/email/SecretA/SecretB',
      '/en/invite/email/SecretA/SecretB/SecretT',
      '/x/invite/SecretA',
      '/zh/x/invite/SecretA/SecretT',
      // 开头空段
      '//invite/SecretA',
      '//invite/email/SecretA',
      '//zh/invite/email/SecretA',
      // 中间空段
      '/invite//SecretA',
      '/invite///SecretA',
      '/invite//email/SecretA/SecretT',
      '/invite/Email/SecretA//SecretB',
      '/invite/email/SecretA//SecretB',
      // 语言前缀加空段
      '/zh/invite//SecretA',
      '/zh//invite//SecretA',
      '/zh//invite/email/SecretA',
      '/en//invite/SecretA/SecretB',
      '/zh/invite//email/SecretA/SecretT',
      // 语言前缀下的应用区与分享页、分享卡片
      '/zh/app/SecretA',
      '/zh/APP/SecretA/SecretB',
      '/zh/%61pp/SecretA',
      '/app/SecretA/SecretB',
      '/s/SecretA/SecretB',
      '/zh/s/SecretA/SecretB/SecretT',
      '/zh/share-card/SecretA',
      // 大小写与编码变体
      '/%41σ/SecretA',
      '/%41Σ/SecretA/SecretB',
      '/aσ/SecretA',
      '/zh/%41ς/SecretA',
      '/%69nvite/SecretA',
    ]
    for (const tokenPaths of patterns)
      for (const path of paths) {
        const label = `${tokenPaths.join(',')} ${path}`
        const old = before(path, tokenPaths, locales)
        const now = rewritePvuvPath(path, { tokenPaths, locales })
        if (path.replace(/\/$/, '').slice(1).includes('//') || path.startsWith('//'))
          expect(now, label).toBe('/:token')
        for (const secret of ['SecretA', 'SecretB', 'SecretT'])
          if (path.includes(secret) && !old.includes(secret))
            expect(now, label).not.toContain(secret)
      }
  })
})

describe('rewritePvuvReport 应用区事件', () => {
  const drops: string[] = []
  const withDrops = { origin, locales: ['en', 'zh'], onDrop: (kind: string) => drops.push(kind) }

  it('f.js 已加载后客户端跳进带语言前缀、编码或大小写变体的应用区：该页事件整条丢弃', () => {
    for (const path of [
      '/zh/app/demo',
      '/ZH/APP/demo',
      '/%61pp/demo',
      '/zh//account',
      '/en/admin/users',
      '/%ZZ/x',
      '/app',
    ]) {
      drops.length = 0
      expect(
        rewritePvuvReport(
          JSON.stringify(event({ u: `${origin}${path}`, r: `${origin}/pricing` })),
          withDrops,
        ),
        path,
      ).toBeNull()
      expect(drops, path).toEqual(['event'])
    }
  })

  it('批量上报只丢应用区那条；下一页把应用区地址作为来源时按路径规则脱敏后保留', () => {
    const body = JSON.stringify([
      event({ u: `${origin}/zh/app/demo`, r: `${origin}/pricing` }),
      event({ u: `${origin}/pricing`, r: `${origin}/zh/app/demo` }),
    ])
    const out = JSON.parse(rewritePvuvReport(body, withDrops) as string)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ u: `${origin}/pricing`, r: `${origin}/app` })
    expect(body).toContain('demo')
    expect(JSON.stringify(out)).not.toContain('demo')
  })

  it('外站与普通公开页的事件不受影响', () => {
    for (const u of [`${origin}/apple`, `${origin}/zh/pricing`, 'https://other.example/app/x'])
      expect(rewritePvuvReport(JSON.stringify(event({ u })), withDrops), u).not.toBeNull()
  })
})

describe('rewritePvuvReport 敏感页事件', () => {
  const drops: string[] = []
  const withDrops = { origin, locales: ['en', 'zh'], onDrop: (kind: string) => drops.push(kind) }
  const sensitive = [
    `/s/sample/${FAKE}`,
    `/zh/S/sample/${FAKE}`,
    `/%73/sample/${FAKE}`,
    '/Login?redirect=%2Faccept-invitation%3Fid%3Dx',
    `/ZH/Reset-Password?token=${FAKE}`,
    `/accept-invitation?id=${FAKE_ID}`,
    '/zh/verify-email?error=x',
  ]

  it('f.js 已加载后客户端跳进分享页或认证页（含语言前缀、编码与大小写变体）：该页事件整条丢弃', () => {
    for (const path of sensitive) {
      drops.length = 0
      expect(
        rewritePvuvReport(
          JSON.stringify(event({ u: `${origin}${path}`, r: `${origin}/pricing` })),
          withDrops,
        ),
        path,
      ).toBeNull()
      expect(drops, path).toEqual(['event'])
    }
  })

  it('与浏览器门禁同一判定：门禁拒绝的路径事件丢弃，放行的保留', () => {
    for (const path of [...sensitive, '/pricing', '/slides', '/blog/login-tips', '/zh/pricing']) {
      const out = rewritePvuvReport(JSON.stringify(event({ u: `${origin}${path}` })), withDrops)
      expect(out === null, path).toBe(!pvuvPathAllowed(path.split('?')[0] ?? '', ['en', 'zh']))
    }
  })

  it('批量上报只丢敏感页那条；下一页把它作为来源时按路径规则脱敏后保留', () => {
    const body = JSON.stringify([
      event({ u: `${origin}/zh/S/sample/${FAKE}`, r: `${origin}/pricing` }),
      event({ u: `${origin}/pricing`, r: `${origin}/zh/S/sample/${FAKE}` }),
      event({ u: `${origin}/`, r: `${origin}/Login?redirect=%2Fapp%2F${FAKE}` }),
    ])
    const out = JSON.parse(rewritePvuvReport(body, withDrops) as string)
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ u: `${origin}/pricing`, r: `${origin}/zh/S/:token` })
    expect(out[1]).toMatchObject({ u: `${origin}/`, r: `${origin}/Login` })
    expect(JSON.stringify(out)).not.toContain(FAKE)
  })
})

describe('编码斜杠、多重编码与点段变体', () => {
  const locales = ['en', 'zh']
  const blocked = [
    `/s%2Fsample%2F${FAKE}`,
    `/S%2fsample%2f${FAKE}`,
    `/s%252Fsample%252F${FAKE}`,
    `/%2573/sample/${FAKE}`,
    `/zh%2Fs%2Fsample%2F${FAKE}`,
    `/blog/..%2F..%2Fs/sample/${FAKE}`,
    `/blog/%252E%252E/s/sample/${FAKE}`,
    `/x/..%5Creset-password%2F${FAKE}`,
    `/Login%2F${FAKE}`,
    `/zh/reset-password%252F${FAKE}`,
    `/%2561pp/${FAKE}`,
    `/zh%2Fapp%2F${FAKE}`,
  ]

  it('门禁、当前地址 u、来源三处结果一致：门禁拒绝、u 整条丢弃、来源不含令牌', () => {
    for (const path of blocked) {
      expect(pvuvPathAllowed(path, locales), path).toBe(false)
      expect(
        rewritePvuvReport(JSON.stringify(event({ u: `${origin}${path}` })), { origin, locales }),
        path,
      ).toBeNull()
      const out = rewritePvuvReport(
        JSON.stringify(event({ u: `${origin}/pricing`, r: `${origin}${path}` })),
        { origin, locales },
      )
      expect(out, path).not.toBeNull()
      expect(out, path).not.toContain(FAKE)
      expect(rewritePvuvPath(path, { locales }), path).not.toContain(FAKE)
    }
  })

  it('普通路径里合法的编码斜杠：门禁放行，u 与来源都保留原样', () => {
    for (const path of [
      '/blog/AI%2FML',
      '/blog/100%25-guide',
      '/blog/100%25%2Fguide',
      '/blog/AI%252FML',
      '/zh/blog/a%2Fb',
    ]) {
      expect(rewritePvuvPath(path, { locales }), path).toBe(path)
      expect(pvuvPathAllowed(path, locales), path).toBe(true)
      const out = rewritePvuvReport(
        JSON.stringify(event({ u: `${origin}${path}`, r: `${origin}${path}` })),
        { origin, locales },
      )
      expect(JSON.parse(out as string), path).toMatchObject({
        u: `${origin}${path}`,
        r: `${origin}${path}`,
      })
    }
  })
})

describe('来源指向敏感前缀：前缀后的段一律不保留', () => {
  const locales = ['en', 'zh']

  it('原有规则不认识的令牌形态也裁到前缀，分享页与应用区保留已有脱敏形式', () => {
    const cases: [string, string][] = [
      ['/login/plain-code', '/login/:token'],
      ['/Reset-Password/abc123/extra', '/Reset-Password/:token'],
      ['/zh/verify-email/short', '/zh/verify-email/:token'],
      ['/accept-invitation/inv42', '/accept-invitation/:token'],
      ['/s/sample/short/extra', '/s/:token'],
      ['/zh/s/sample/short', '/zh/s/:token'],
      ['/zh/app/projects/p1', '/app'],
      ['/login', '/login'],
      ['/zh/register/', '/zh/register'],
    ]
    for (const [path, expected] of cases) {
      expect(rewritePvuvPath(path, { locales }), path).toBe(expected)
      const out = rewritePvuvReport(
        JSON.stringify(event({ u: `${origin}/pricing`, r: `${origin}${path}` })),
        { origin, locales },
      )
      expect(JSON.parse(out as string).r, path).toBe(`${origin}${expected}`)
    }
  })

  it('衍生项目加的多段敏感前缀同样裁剪', () => {
    expect(
      rewritePvuvPath('/members/settings/plain-code', {
        locales,
        sensitivePaths: [...PVUV_SENSITIVE_PATHS, '/members/settings'],
      }),
    ).toBe('/members/settings/:token')
  })

  it('配置里的敏感前缀写成编码形式：按段对齐的来源与门禁同一比对，门禁拦下、来源裁成前缀 + :token', () => {
    const sensitivePaths = [...PVUV_SENSITIVE_PATHS, '/members/%2573ettings']
    const path = '/ZH/Members/Settings/plain-code/'
    expect(isPvuvBlockedPath(path, locales, undefined, sensitivePaths)).toBe(true)
    expect(rewritePvuvPath(path, { locales, sensitivePaths })).toBe('/ZH/Members/Settings/:token')
    const out = rewritePvuvReport(
      JSON.stringify(event({ u: `${origin}/pricing`, r: `${origin}${path}` })),
      { origin, locales, sensitivePaths },
    )
    expect(JSON.parse(out as string).r).toBe(`${origin}/ZH/Members/Settings/:token`)
  })

  it('自定义敏感前缀替换默认列表时，分享前缀仍固定生效：来源折叠为 :token，当前页整条不上报', () => {
    const custom = { origin, locales, sensitivePaths: ['/members/settings'] }
    const share = 'AbCdEfGhIjKlMnOpQrStUv'
    const cases: [string, string][] = [
      [`/s/sample/${share}`, '/s/:token'],
      [`/share-card/sample/${share}.png`, '/share-card/:token'],
      [`/zh/s/sample/${share}`, '/zh/s/:token'],
      [`/S/Sample/${share}`, '/S/:token'],
      [`/Share-Card/sample/${share}.png`, '/Share-Card/:token'],
      [`/s%2Fsample%2F${share}`, '/:token'],
      [`/share-card%2Fsample%2F${share}.png`, '/:token'],
    ]
    for (const [path, expected] of cases) {
      expect(rewritePvuvPath(path, custom), path).toBe(expected)
      const referrer = rewritePvuvReport(
        JSON.stringify(event({ u: `${origin}/pricing`, r: `${origin}${path}` })),
        custom,
      )
      expect(referrer, path).not.toContain(share)
      expect(JSON.parse(referrer as string).r, path).toBe(`${origin}${expected}`)
      expect(isPvuvBlockedPath(path, locales, undefined, custom.sensitivePaths), path).toBe(true)
      expect(
        rewritePvuvReport(JSON.stringify(event({ u: `${origin}${path}` })), custom),
        path,
      ).toBeNull()
    }
    expect(pvuvPathAllowed(`/share-card/sample/${share}.png`, locales, ['/members/settings'])).toBe(
      false,
    )
  })
})

describe('首触落地路径 landing_path', () => {
  function landing(value: string) {
    const out = rewritePvuvReport(
      JSON.stringify(
        event({ e: 'signup_start', u: `${origin}/`, p: { landing_path: value, plan: 'pro' } }),
      ),
      { origin },
    )
    return JSON.parse(out as string).p
  }

  it('没有首触记录（缺省值 (none)）时省略该字段，不折叠成 /:token', () => {
    expect(landing('(none)')).toEqual({ plan: 'pro' })
  })

  it('正常路径照常记录', () => {
    expect(landing('/pricing?utm_source=x')).toEqual({ landing_path: '/pricing', plan: 'pro' })
  })

  it('无法安全记录的路径隐私折叠为 /:token', () => {
    expect(landing(`/${encodeURIComponent('八字')}`)).toEqual({
      landing_path: '/:token',
      plan: 'pro',
    })
    expect(landing('/八字')).toEqual({ landing_path: '/:token', plan: 'pro' })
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

  it('批量只丢不合规的那一条事件；全部丢弃时返回 null', () => {
    const drops: string[] = []
    const out = rewritePvuvReport(
      JSON.stringify([
        event({ e: 'page_leave', u: `${origin}/blog/${FAKE_ID}` }),
        event({ u: `${origin}/`, r: `${origin}/s/sample/${FAKE}` }),
        event({ e: 'custom', u: `${origin}/`, p: { other: `/s/sample/${FAKE}` } }),
        { e: 'no-site' },
      ]),
      { ...options, onDrop: (kind, path) => drops.push(`${kind}:${path}`) },
    )
    expect(out).not.toContain(FAKE)
    expect(JSON.parse(out as string).map((item: { e: string }) => item.e)).toEqual([
      'page_leave',
      'pageview',
    ])
    expect(drops).toEqual(['event:2', 'event:3'])
    expect(rewritePvuvReport(JSON.stringify([{ e: 'x' }]), options)).toBeNull()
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

  it('首触落地路径永远按站内路径改写，不会被解析成别的主机', () => {
    const cases = [
      ['//SampleKey/invite', '/:token'],
      ['\\\\SampleKey/invite', '/:token'],
      ['/\\SampleKey/invite', '/:token'],
      ['／／SampleKey/invite', '/:token'],
      ['https://SampleKey/invite', '/:token'],
      ['//zh/app/x', '/:token'],
      ['SampleKey/invite', '/:token'],
      ['/zh/app/SampleKey', '/app'],
      ['/S/SampleKey/x?utm_source=news&token=x#h', '/S/:token'],
    ] as const
    for (const [value, expected] of cases) {
      expect(rewritePvuvSitePath(value, options), value).toBe(expected)
      const out = rewritePvuvReport(
        JSON.stringify(event({ e: 'signup_start', p: { landing_path: value } })),
        options,
      )
      const landing = JSON.parse(out as string).p.landing_path
      expect(landing, value).toBe(expected)
      expect(landing, value).not.toMatch(/^[a-z]+:|^\/\//i)
    }
    // 地址字段里的协议相对地址仍按外站处理（只有站内路径字段固定为本站）
    expect(rewritePvuvUrl('//SampleKey/invite', options)).toBe('https://samplekey')
  })

  it('首触落地路径按白名单判断：路径部分含协议、连续分隔符、反斜杠、点段、编码、全角或非 ASCII 字符的整条折叠为 /:token', () => {
    const invite = { origin, tokenPaths: ['/invite/:token'] }
    const collapsed = [
      // 协议后单斜杠：以前解析出主机名 SampleKey 写进路径
      'http:/SampleKey/invite',
      'HTTP:/SampleKey/invite',
      'hTtPs:SampleKey/invite',
      'https:\\SampleKey/invite',
      'javascript:/SampleKey',
      'ftp:/SampleKey/invite',
      'x-custom:/SampleKey/invite',
      'SampleKey:8080/invite',
      'ｈｔｔｐ：／SampleKey/invite',
      // 点段：以前 https://SampleKey/../../invite/ShortValue 得到 /https:/invite/ShortValue
      'https://SampleKey/../../invite/ShortValue',
      '/../invite/ShortValue',
      '/./invite/ShortValue',
      '/invite/ShortValue/..',
      '/invite/./ShortValue',
      '/x/%2e%2e/invite/ShortValue',
      '/x/%2E%2E/invite/ShortValue',
      '/x/.%2e/invite/ShortValue',
      '/x/%252e%252e/invite/ShortValue',
      '/x/．．/invite/ShortValue',
      '/x/%EF%BC%8E%EF%BC%8E/invite/ShortValue',
      '/x/..?utm_source=news',
      // 连续分隔符与反斜杠（含编码、全角、混合）
      '/%2FSampleKey/invite/ShortValue',
      '/%2fSampleKey/invite/ShortValue',
      '/%252FSampleKey/invite/ShortValue',
      '/invite%2F%2FShortValue',
      '/invite/%5CShortValue',
      '/invite/%5cShortValue',
      '/invite\\ShortValue',
      '/\\/SampleKey/invite',
      '\\/SampleKey/invite',
      '/invite／／ShortValue',
      '/invite/%EF%BC%8F/ShortValue',
      '/invite/%EF%BC%BCShortValue',
      '/invite/＼ShortValue',
      '/invite//ShortValue',
      // 不以 / 开头、多重编码未收敛
      'invite/ShortValue',
      '?x=/invite/ShortValue',
      `/invite/%${'25'.repeat(8)}2F`,
      // 白名单：单个编码斜杠、多重编码、编码全角斜杠、任意编码、非 ASCII 都不合格（旧黑名单会放过前四种之一）
      '/invite%2FShortValue',
      '/invite%252FShortValue',
      '/invite%25252FShortValue',
      '/invite%EF%BC%8FShortValue',
      '/invite/%41ShortValue',
      '/pricing%20plan',
      '/zh/八字',
      '/invite/ShortValue\u00e9',
      '/pricing;x',
      '/pricing:x',
    ]
    for (const value of collapsed) {
      expect(rewritePvuvSitePath(value, invite), value).toBe('/:token')
      const out = rewritePvuvReport(
        JSON.stringify(event({ e: 'signup_start', p: { landing_path: value } })),
        invite,
      )
      const landing = JSON.parse(out as string).p.landing_path
      expect(landing, value).toBe('/:token')
    }
    // 普通站内路径照常改写；`.` 出现在段内（不是整段点段）不算
    expect(rewritePvuvSitePath('/', invite)).toBe('/')
    expect(rewritePvuvSitePath('/zh/pricing', invite)).toBe('/zh/pricing')
    expect(rewritePvuvSitePath('/blog/v1.2/x', invite)).toBe('/blog/v1.2/x')
    expect(rewritePvuvSitePath('/invite/ShortValue', invite)).toBe('/invite/:token')
    expect(rewritePvuvSitePath('/invite/ShortValue?utm_source=news&token=x', invite)).toBe(
      '/invite/:token',
    )
    expect(rewritePvuvSitePath('/blog/v1.2/...', invite)).toBe('/blog/v1.2/...')
    expect(rewritePvuvSitePath('/pricing/?utm_source=news#x', invite)).toBe('/pricing/')
    expect(rewritePvuvSitePath('/pricing?r=//SampleKey', invite)).toBe('/pricing')
    // 地址字段 u、r 仍按原地址规则：协议后单斜杠是外站地址，只留 origin
    expect(rewritePvuvUrl('http:/SampleKey/invite', invite)).toBe('http://samplekey')
    expect(rewritePvuvUrl(`${origin}/x/../invite/ShortValue`, invite)).toBe(
      `${origin}/invite/:token`,
    )
  })

  it('首触落地路径不 trim：前导空格整条折叠为 /:token', () => {
    expect(rewritePvuvSitePath(' /pricing?utm_source=news', options)).toBe('/:token')
  })

  it('首触落地路径只记路径：查询整段丢弃，分享令牌不随查询外发', () => {
    const value = '/s/ShortValue?utm_source=ShortValue'
    expect(rewritePvuvSitePath(value, options)).toBe('/s/:token')
    const out = rewritePvuvReport(
      JSON.stringify(event({ e: 'signup_start', p: { landing_path: value } })),
      options,
    ) as string
    expect(JSON.parse(out).p.landing_path).toBe('/s/:token')
    expect(out).not.toContain('ShortValue')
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

  it('非软字段出现地址类值时丢弃该事件', () => {
    for (const fields of [
      { lang: `/x?token=${FAKE}` },
      { x: { x8: 1, x9: `https://a.b/?${FAKE}` } },
      { p: { other: `/s/sample/${FAKE}` } },
      { p: { nested: { deep: `https://x.example/?t=${FAKE}` } } },
      { ft: { s: `?token=${FAKE}` } },
    ])
      expect(
        rewritePvuvReport(JSON.stringify(event({ u: `${origin}/`, ...fields })), options),
      ).toBeNull()
    // 列表可由调用方收窄：未列出的 p.href 按普通字段处理
    expect(
      rewritePvuvReport(
        JSON.stringify(event({ u: `${origin}/`, p: { href: 'https://partner.example/' } })),
        { origin, urlFields: ['u', 'r'] },
      ),
    ).toBeNull()
  })

  it('软字段（错误、点击摘要、表单标识）出现地址类值时只删该字段，事件保留', () => {
    const drops: string[] = []
    const out = rewritePvuvReport(
      JSON.stringify(
        event({
          e: 'page_leave',
          u: `${origin}/pricing`,
          d: 1200,
          p: {
            err: [
              {
                m: 'Failed to fetch dynamically imported module: https://arcanumber.com/assets/a.js',
                n: 1,
              },
            ],
            ck: [{ s: `a.link|https://headbopcreator.com/?t=${FAKE}`, n: 1 }],
            form: `#${FAKE}?token=x`,
            mm: [1, 2],
          },
        }),
      ),
      { ...options, onDrop: (kind, path) => drops.push(`${kind}:${path}`) },
    ) as string
    expect(out).not.toContain(FAKE)
    expect(JSON.parse(out)).toMatchObject({ e: 'page_leave', d: 1200, p: { mm: [1, 2] } })
    expect(JSON.parse(out).p).not.toHaveProperty('err')
    expect(JSON.parse(out).p).not.toHaveProperty('ck')
    expect(drops).toEqual(['field:p.err', 'field:p.ck', 'field:p.form'])
  })

  it('表单标识 form@<路径> 的路径按地址脱敏', () => {
    const rewrite = (form: string) =>
      JSON.parse(
        rewritePvuvReport(
          JSON.stringify(event({ e: 'form_start', u: `${origin}/`, p: { form } })),
          options,
        ) as string,
      ).p.form
    expect(rewrite(`form@/s/sample/${FAKE}`)).toBe('form@/s/:token')
    expect(rewrite('form@/s/sample/SECRETshort')).toBe('form@/s/:token')
    expect(rewrite(`form@/admin/users/${FAKE_ID}`)).toBe('form@/admin')
    expect(rewrite('form@/pricing')).toBe('form@/pricing')
    expect(rewrite('form[newsletter]')).toBe('form[newsletter]')
    expect(rewrite('#signup')).toBe('#signup')
  })

  it('事件去重 id ceid 原样保留；值像地址时与其他字段一样丢弃整条事件', () => {
    const drops: string[] = []
    const ceid = '3f2b8c1e9d4a4b6f8a1c5e7d9b0a2c4e' // v4 UUID 去连字符，与 f.js 实际生成一致
    const out = JSON.parse(
      rewritePvuvReport(JSON.stringify(event({ u: `${origin}/`, ceid })), {
        ...options,
        onDrop: (kind, path) => drops.push(`${kind}:${path}`),
      }) as string,
    )
    expect(out.ceid).toBe(ceid)
    expect(drops).toEqual([])
    const addressDrops: string[] = []
    expect(
      rewritePvuvReport(JSON.stringify(event({ u: `${origin}/`, ceid: `${origin}/s/x/${FAKE}` })), {
        ...options,
        onDrop: (kind, path) => addressDrops.push(`${kind}:${path}`),
      }),
    ).toBeNull()
    expect(addressDrops).toHaveLength(1)
  })

  it('不认识的顶层字段删除；关闭白名单时按普通字段处理', () => {
    const drops: string[] = []
    const out = JSON.parse(
      rewritePvuvReport(JSON.stringify(event({ u: `${origin}/`, newMetric: 3, q: `?t=${FAKE}` })), {
        ...options,
        onDrop: (kind, path) => drops.push(`${kind}:${path}`),
      }) as string,
    )
    expect(out).not.toHaveProperty('newMetric')
    expect(out).not.toHaveProperty('q')
    expect(drops).toEqual(['field:newMetric', 'field:q'])
    const open = { ...options, knownFields: false as const }
    expect(
      JSON.parse(
        rewritePvuvReport(JSON.stringify(event({ u: `${origin}/`, newMetric: 3 })), open) as string,
      ),
    ).toMatchObject({ newMetric: 3 })
    expect(
      rewritePvuvReport(JSON.stringify(event({ u: `${origin}/`, q: `?t=${FAKE}` })), open),
    ).toBeNull()
  })

  it('只是主机名的来源（另一站、本站带 www）照常保留，带路径或参数时仍按地址处理', () => {
    const multi = { origin, hosts: ['arcanumber.com', 'ganjiday.com'] }
    const kept = rewritePvuvReport(
      JSON.stringify([
        event({ e: 'tool_submit', u: `${origin}/`, p: { source: 'ganjiday.com', tool: 'x' } }),
        event({ u: `${origin}/`, p: { source: 'www.arcanumber.com' } }),
        event({ u: `${origin}/`, ft: { s: 'ganjiday.com', r: 'https://ganjiday.com/' } }),
        event({ u: `${origin}/`, p: { source: 'arcanumber.com:443' } }),
      ]),
      multi,
    ) as string
    expect(JSON.parse(kept)).toHaveLength(4)
    expect(JSON.parse(kept)[2].ft).toEqual({ s: 'ganjiday.com', r: 'https://ganjiday.com/' })
    for (const source of [
      `ganjiday.com/x?t=${FAKE}`,
      `ganjiday.com?t=${FAKE}`,
      'see arcanumber.com now',
    ])
      expect(
        rewritePvuvReport(JSON.stringify(event({ u: `${origin}/`, p: { source } })), multi),
      ).toBeNull()
  })

  it('蜜罐参数 __pvhp 只在值为 1 时保留', () => {
    expect(rewritePvuvUrl(`${origin}/pricing?__pvhp=1&token=${FAKE}`, options)).toBe(
      `${origin}/pricing?__pvhp=1`,
    )
    expect(rewritePvuvUrl(`${origin}/pricing?__pvhp=${FAKE}`, options)).toBe(`${origin}/pricing`)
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
      r: 'https://ganjiday.com/zh-hant/s/:token',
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

it('Plausible 与首触归因的分享路径脱敏结果与 pvuv 相同', () => {
  for (const locale of ['', '/en', '/zh'])
    for (const share of PVUV_SHARE_PATHS)
      for (const path of [
        `${locale}${share}/sample/RAW-TOKEN`,
        `${locale}${share}/sample/RAW-TOKEN/x/`,
        `${locale}${share.toUpperCase()}/sample/RAW-TOKEN`,
        `${locale}/%${share.charCodeAt(1).toString(16)}${share.slice(2)}/sample/RAW-TOKEN`,
        `${locale}/%25${share.charCodeAt(1).toString(16)}${share.slice(2)}/sample/RAW-TOKEN`,
        `${locale}${share}%2Fsample%2FRAW-TOKEN`,
        `${locale}${share}//sample/RAW-TOKEN`,
        `${locale}/blog/..%2F..%2F${share.slice(1)}/RAW-TOKEN`,
      ]) {
        expect(analyticsPath(path), path).toBe(rewritePvuvPath(path, { locales: ['en', 'zh'] }))
        expect(analyticsPath(path), path).not.toContain('RAW-TOKEN')
      }
})
