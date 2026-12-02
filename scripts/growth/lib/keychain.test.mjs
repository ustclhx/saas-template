import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createKeychain, KEYCHAIN_ACCOUNT } from './keychain.mjs'
import { createRedactor } from './redact.mjs'

const SECRET = 'xat_fakeSecretValueForTests_0123456789abcdefghij'

/** 假 security：按 service 存若干条目，记录每次调用的参数与标准输入。 */
function fakeSecurity(items = []) {
  const calls = []
  const store = items.map((item) => ({ ...item }))
  const run = async (command, args, { input } = {}) => {
    calls.push({ command, args, input })
    assert.equal(command, 'security')
    if (args[0] === 'dump-keychain')
      return {
        code: 0,
        stdout: store
          .map(
            (item) =>
              `keychain: "login"\nattributes:\n    "acct"<blob>="${item.account}"\n    "svce"<blob>="${item.service}"`,
          )
          .join('\n'),
        stderr: '',
      }
    if (
      args[0] === 'find-generic-password' &&
      run.readCode &&
      args.includes('-w') &&
      store.some((x) => x.service === args[args.indexOf('-s') + 1])
    )
      return { code: run.readCode, stdout: '', stderr: 'User interaction is not allowed.' }
    if (args[0] === 'find-generic-password') {
      const service = args[args.indexOf('-s') + 1]
      const account = args.includes('-a') ? args[args.indexOf('-a') + 1] : undefined
      const item = store.find((x) => x.service === service && (!account || x.account === account))
      if (!item) return { code: 44, stdout: '', stderr: 'not found' }
      return args.includes('-w')
        ? { code: 0, stdout: `${item.value}\n`, stderr: '' }
        : { code: 0, stdout: `    "acct"<blob>="${item.account}"\n`, stderr: '' }
    }
    if (args[0] === 'delete-generic-password') {
      const service = args[args.indexOf('-s') + 1]
      const i = store.findIndex((x) => x.service === service && x.account === KEYCHAIN_ACCOUNT)
      if (i < 0) return { code: 44, stdout: '', stderr: '' }
      store.splice(i, 1)
      return { code: 0, stdout: '', stderr: '' }
    }
    if (args[0] === '-i') {
      const match = /^add-generic-password -U -a (\S+) -s "([^"]+)" -w "([^"]*)"\n$/.exec(input)
      assert.ok(match, 'security -i 输入格式')
      const [, account, service, value] = match
      const existing = store.find((x) => x.service === service && x.account === account)
      if (existing) existing.value = run.corrupt ? 'other' : value
      else store.push({ account, service, value: run.corrupt ? 'other' : value })
      return { code: 0, stdout: '', stderr: '' }
    }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  return { run, calls, store }
}

describe('keychain 读取', () => {
  it('环境变量优先于钥匙串', async () => {
    const fake = fakeSecurity([
      { account: 'x', service: 'pvuv-provision-token', value: 'from-keychain' },
    ])
    const keychain = createKeychain({
      run: fake.run,
      env: { PVUV_PROVISION_TOKEN: 'from-env-value' },
      platform: 'darwin',
    })
    assert.deepEqual(
      await keychain.read('pvuv-provision-token', { envVar: 'PVUV_PROVISION_TOKEN' }),
      {
        ok: true,
        value: 'from-env-value',
        source: 'env',
      },
    )
    assert.equal(fake.calls.length, 0)
  })

  it('只按条目名匹配，account 不限，读到的值登记到 redact', async () => {
    const fake = fakeSecurity([
      { account: 'owner', service: 'pvuv-provision-token', value: SECRET },
    ])
    const redact = createRedactor()
    const keychain = createKeychain({ run: fake.run, env: {}, redact, platform: 'darwin' })
    const result = await keychain.read('pvuv-provision-token')
    assert.equal(result.value, SECRET)
    assert.equal(redact.apply(`x ${SECRET}`), 'x [已隐藏]')
  })

  it('缺失与同名多条', async () => {
    const fake = fakeSecurity([
      { account: 'a', service: 'dup', value: 'v1-value' },
      { account: 'b', service: 'dup', value: 'v2-value' },
    ])
    const keychain = createKeychain({ run: fake.run, env: {}, platform: 'darwin' })
    assert.equal((await keychain.read('nope', { envVar: 'NOPE' })).reason, 'missing')
    const dup = await keychain.read('dup')
    assert.equal(dup.reason, 'duplicate')
    assert.match(dup.message, /2 个名为 dup/)
  })

  it('非 macOS 只能用环境变量', async () => {
    const keychain = createKeychain({ run: fakeSecurity().run, env: {}, platform: 'linux' })
    const result = await keychain.read('growth-admin-email', { envVar: 'GROWTH_ADMIN_EMAIL' })
    assert.equal(result.ok, false)
    assert.match(result.message, /GROWTH_ADMIN_EMAIL/)
  })
})

describe('keychain 写入', () => {
  it('密钥只经标准输入传递，参数中没有密钥，写入后读回核对', async () => {
    const fake = fakeSecurity()
    const keychain = createKeychain({ run: fake.run, env: {}, platform: 'darwin' })
    await keychain.write('growth-admin-mcp-demo', SECRET)
    for (const call of fake.calls)
      assert.ok(!call.args.join(' ').includes(SECRET), `参数泄露：${call.args[0]}`)
    const write = fake.calls.find((call) => call.args[0] === '-i')
    assert.ok(write.input.includes(SECRET))
    assert.deepEqual(fake.store, [
      { account: KEYCHAIN_ACCOUNT, service: 'growth-admin-mcp-demo', value: SECRET },
    ])
  })

  it('更新本命令写入的已有条目', async () => {
    const fake = fakeSecurity([{ account: KEYCHAIN_ACCOUNT, service: 's', value: 'old-value' }])
    await createKeychain({ run: fake.run, env: {}, platform: 'darwin' }).write('s', SECRET)
    assert.equal(fake.store.length, 1)
    assert.equal(fake.store[0].value, SECRET)
  })

  it('读回不一致、同名多条、他人条目时报错', async () => {
    const corrupt = fakeSecurity()
    corrupt.run.corrupt = true
    await assert.rejects(
      createKeychain({ run: corrupt.run, env: {}, platform: 'darwin' }).write('s', SECRET),
      { code: 'verify-failed' },
    )
    const dup = fakeSecurity([
      { account: 'a', service: 's', value: 'value-1' },
      { account: 'b', service: 's', value: 'value-2' },
    ])
    await assert.rejects(
      createKeychain({ run: dup.run, env: {}, platform: 'darwin' }).write('s', SECRET),
      {
        code: 'duplicate',
      },
    )
    const foreign = fakeSecurity([{ account: 'owner', service: 's', value: 'value-1' }])
    await assert.rejects(
      createKeychain({ run: foreign.run, env: {}, platform: 'darwin' }).write('s', SECRET),
      {
        code: 'foreign',
      },
    )
  })

  it('拒绝无法安全引用的值', async () => {
    await assert.rejects(
      createKeychain({ run: fakeSecurity().run, env: {}, platform: 'darwin' }).write(
        's',
        'a"b-value',
      ),
      { code: 'unquotable' },
    )
  })
})

describe('keychain 预检与删除', () => {
  it('checkWritable 不写入任何东西，报出他人条目、重复与无法引用的值', async () => {
    const fake = fakeSecurity([
      { account: 'owner', service: 'foreign', value: 'value-1' },
      { account: 'a', service: 'dup', value: 'value-1' },
      { account: 'b', service: 'dup', value: 'value-2' },
      { account: KEYCHAIN_ACCOUNT, service: 'mine', value: 'value-1' },
    ])
    const keychain = createKeychain({ run: fake.run, env: {}, platform: 'darwin' })
    assert.equal((await keychain.checkWritable('foreign')).code, 'foreign')
    assert.equal((await keychain.checkWritable('dup')).code, 'duplicate')
    assert.equal((await keychain.checkWritable('mine', 'a"b')).code, 'unquotable')
    assert.deepEqual(await keychain.checkWritable('mine', SECRET), { ok: true, exists: true })
    assert.deepEqual(await keychain.checkWritable('absent'), { ok: true, exists: false })
    assert.ok(!fake.calls.some((call) => call.args[0] === '-i'))
    assert.equal(
      (await createKeychain({ run: fake.run, platform: 'linux' }).checkWritable('x')).code,
      'unavailable',
    )
  })

  it('写入命令已执行后的失败带 changed 标记，预检失败不带', async () => {
    const corrupt = fakeSecurity()
    corrupt.run.corrupt = true
    await assert.rejects(
      createKeychain({ run: corrupt.run, env: {}, platform: 'darwin' }).write('s', SECRET),
      (error) => error.code === 'verify-failed' && error.changed === true,
    )
    const foreign = fakeSecurity([{ account: 'owner', service: 's', value: 'value-1' }])
    await assert.rejects(
      createKeychain({ run: foreign.run, env: {}, platform: 'darwin' }).write('s', SECRET),
      (error) => error.code === 'foreign' && error.changed === undefined,
    )
  })

  it('remove 只删除本命令写入的条目，不存在视为成功', async () => {
    const fake = fakeSecurity([{ account: KEYCHAIN_ACCOUNT, service: 's', value: SECRET }])
    const keychain = createKeychain({ run: fake.run, env: {}, platform: 'darwin' })
    await keychain.remove('s')
    await keychain.remove('s')
    assert.equal(fake.store.length, 0)
  })
})

describe('keychain 读取失败与存在性', () => {
  it('只有退出码 44 视为不存在，其他非 0 返回 error', async () => {
    const fake = fakeSecurity([{ account: KEYCHAIN_ACCOUNT, service: 's', value: SECRET }])
    fake.run.readCode = 36
    const keychain = createKeychain({ run: fake.run, env: {}, platform: 'darwin' })
    const result = await keychain.read('s')
    assert.equal(result.reason, 'error')
    assert.match(result.message, /退出码 36/)
    assert.equal((await keychain.read('absent')).reason, 'missing')
  })

  it('checkWritable 报告签发前条目是否存在', async () => {
    const fake = fakeSecurity([{ account: KEYCHAIN_ACCOUNT, service: 's', value: SECRET }])
    const keychain = createKeychain({ run: fake.run, env: {}, platform: 'darwin' })
    assert.deepEqual(await keychain.checkWritable('s'), { ok: true, exists: true })
    assert.deepEqual(await keychain.checkWritable('absent'), { ok: true, exists: false })
  })
})
