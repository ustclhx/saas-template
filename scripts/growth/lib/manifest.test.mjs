import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  buildManifest,
  ManifestLeakError,
  publicManifest,
  readSourcesDoc,
  renderSourcesDoc,
  SOURCES_DOC,
  writeManifest,
} from './manifest.mjs'
import { createRedactor } from './redact.mjs'

const SECRET = 'xat_secretSecretSecretSecret_0123456789abcdefgh'
const targets = {
  environments: {
    production: { appUrl: 'https://example.com' },
    staging: { appUrl: 'https://staging.example.com' },
  },
}

function results(manifest) {
  return new Map([
    ['admin-token', { id: 'admin-token', status: 'ok', summary: 'x', manifest }],
    ['pvuv', { id: 'pvuv', status: 'blocked', summary: '缺少凭据' }],
  ])
}

function build(manifest, now = 0) {
  return buildManifest({
    project: 'demo',
    template: '0.12.0',
    targets,
    environments: ['production', 'staging'],
    results: results(manifest),
    now,
  })
}

describe('清单', () => {
  it('按环境合并各步骤的标识，记录步骤状态', () => {
    const manifest = build({ production: { adminMcp: { keychain: 'growth-admin-mcp-demo' } } })
    assert.equal(manifest.environments.production.appUrl, 'https://example.com')
    assert.equal(manifest.environments.production.adminMcp.keychain, 'growth-admin-mcp-demo')
    assert.deepEqual(manifest.steps, { 'admin-token': 'ok', pvuv: 'blocked: 缺少凭据' })
  })

  it('含已登记的密钥时拒绝写入任何文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'growth-leak-'))
    try {
      const redact = createRedactor()
      redact.add(SECRET)
      const manifest = build({ production: { adminMcp: { tokenPrefix: SECRET } } })
      assert.throws(
        () =>
          writeManifest(manifest, {
            root: dir,
            manifestDir: join(dir, 'out'),
            apply: true,
            redact,
          }),
        ManifestLeakError,
      )
      assert.throws(() => readFileSync(join(dir, 'out', 'demo.json')))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('--apply 写仓库文档；只有标识变化时才改写，部分运行保留其他标识', () => {
    const root = mkdtempSync(join(tmpdir(), 'growth-doc-'))
    try {
      const options = {
        root,
        manifestDir: join(root, 'out'),
        apply: true,
        redact: createRedactor(),
      }
      const first = build(
        { production: { adminMcp: { keychain: 'k' }, pvuv: { sites: { 'example.com': 'id1' } } } },
        0,
      )
      assert.equal(writeManifest(first, options).docUpdated, true)
      const docPath = join(root, SOURCES_DOC)
      assert.deepEqual(
        readSourcesDoc(readFileSync(docPath, 'utf8')).environments,
        first.environments,
      )

      // 同样的标识、不同时间：不改写
      assert.equal(
        writeManifest(
          build(
            first.environments.production && { production: first.environments.production },
            1000,
          ),
          options,
        ).docUpdated,
        false,
      )

      // 只运行了 admin-token：pvuv 的标识保留
      const partial = build({ production: { adminMcp: { keychain: 'k2' } } }, 2000)
      assert.equal(writeManifest(partial, options).docUpdated, true)
      const doc = readSourcesDoc(readFileSync(docPath, 'utf8'))
      assert.equal(doc.environments.production.adminMcp.keychain, 'k2')
      assert.deepEqual(doc.environments.production.pvuv, { sites: { 'example.com': 'id1' } })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('计划模式不改仓库文档', () => {
    const root = mkdtempSync(join(tmpdir(), 'growth-plan-'))
    try {
      writeFileSync(join(root, 'marker'), '')
      const { files } = writeManifest(build({}), {
        root,
        manifestDir: join(root, 'out'),
        apply: false,
        redact: createRedactor(),
      })
      assert.equal(files.length, 2)
      assert.throws(() => readFileSync(join(root, SOURCES_DOC)))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('文档中的 JSON 块可以读回', () => {
    const manifest = build({})
    assert.deepEqual(readSourcesDoc(renderSourcesDoc(manifest)), manifest)
    assert.equal(readSourcesDoc('# no json'), null)
  })

  it('仓库文档不含令牌前缀、到期日与步骤摘要，本机清单保留', () => {
    const root = mkdtempSync(join(tmpdir(), 'growth-public-'))
    try {
      const manifest = build({
        production: {
          adminMcp: {
            endpoint: 'https://example.com/api/admin/mcp',
            keychain: 'k',
            tokenPrefix: 'xat_abcdefgh',
            expiresAt: '2027-03-01T00:00:00.000Z',
          },
        },
      })
      assert.equal(publicManifest(manifest).steps.pvuv, 'blocked')
      writeManifest(manifest, {
        root,
        manifestDir: join(root, 'out'),
        apply: true,
        redact: createRedactor(),
      })
      const text = readFileSync(join(root, SOURCES_DOC), 'utf8')
      assert.ok(
        !text.includes('xat_abcdefgh') &&
          !text.includes('2027-03-01') &&
          !text.includes('缺少凭据'),
      )
      assert.deepEqual(readSourcesDoc(text).environments.production.adminMcp, {
        endpoint: 'https://example.com/api/admin/mcp',
        keychain: 'k',
      })
      assert.match(readFileSync(join(root, 'out', 'demo.json'), 'utf8'), /xat_abcdefgh/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
