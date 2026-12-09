// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide-admin/messages.js'
import { Route as ModelsRoute } from '../../routes/admin/models/index.tsx'
import { ModelEditor, newDraft, toDraft } from './admin-model-editor.tsx'
import { fallbacksPayload, selectableFallbacks } from './admin-model-fallbacks.tsx'
import type { getAdminModelForm } from './admin-models.functions.ts'

// 后台模型页渲染较重，建项目验证矩阵并行构建副本、机器负载高时会超过默认 5 秒，这里只放宽时限，不改断言
vi.setConfig({ testTimeout: 20_000 })

const mocks = vi.hoisted(() => ({
  loaderData: vi.fn(),
  navigate: vi.fn(),
  invalidate: vi.fn(),
  onSaved: vi.fn().mockResolvedValue(undefined),
  saveAdminModel: vi.fn().mockResolvedValue({ ok: true, id: 'model' }),
  setAdminModelEnabled: vi.fn().mockResolvedValue({ ok: true, id: 'text-model' }),
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    useLoaderData: mocks.loaderData,
    useNavigate: () => mocks.navigate,
    useSearch: () => ({ offset: 0 }),
  }),
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
  useRouter: () => ({ invalidate: mocks.invalidate }),
}))

vi.mock('./admin-models.functions.ts', () => ({
  copyAdminModel: vi.fn(),
  getAdminModels: vi.fn(),
  getAdminModelForm: vi.fn(),
  saveAdminModel: mocks.saveAdminModel,
  setAdminModelEnabled: mocks.setAdminModelEnabled,
}))

type Form = Awaited<ReturnType<typeof getAdminModelForm>>
type Row = NonNullable<Form['model']>

const tokenPricing = { mode: 'token', inputPer1k: 1, outputPer1k: 1, minCharge: 1 }

/** 渲染编辑器：不传模型时是新建页的表单，否则每个模型一张编辑卡（编辑页每页一张） */
function renderEditors(
  models: Row[] = [],
  fallbackOptions: Form['fallbackOptions'] = models.map(
    ({ key, displayName, kind, provider, enabled, paramsSchema }) => ({
      key,
      displayName,
      kind,
      provider,
      enabled,
      paramsSchema,
    }),
  ),
) {
  const shared = {
    defaults: { text: tokenPricing } as Form['defaults'],
    mediaProviders: ['fal'],
    fallbackOptions,
    onSaved: mocks.onSaved,
  }
  render(
    models.length === 0 ? (
      <ModelEditor initial={newDraft(shared.defaults)} {...shared} />
    ) : (
      <>
        {models.map((model) => (
          <ModelEditor key={model.id} model={model} initial={toDraft(model)} {...shared} />
        ))}
      </>
    ),
  )
}

const textModel = {
  id: 'text-model',
  key: 'text-model',
  displayName: 'DeepSeek Flash',
  kind: 'text' as const,
  provider: 'deepseek',
  providerModelId: 'deepseek-flash',
  pricing: { mode: 'token', inputPer1k: 1, outputPer1k: 1, minCharge: 1 },
  paramsSchema: null,
  tags: [],
  enabled: true,
  sort: 0,
  supportsTools: true,
  fallbacks: [],
}

beforeEach(() => {
  vi.clearAllMocks()
})
afterEach(cleanup)

describe('后台模型编辑器的工具调用标记', () => {
  it('新建文本模型时默认关闭，开启后随新增请求保存', async () => {
    renderEditors()
    const editor = within(screen.getByRole('article', { name: m.admin_new_model() }))
    const toggle = editor.getByRole('switch', { name: m.admin_supports_tool_calls() })
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(toggle)
    fireEvent.change(editor.getByLabelText(m.admin_key(), { exact: true }), {
      target: { value: 'tool-model' },
    })
    fireEvent.change(editor.getByLabelText(m.admin_provider(), { exact: true }), {
      target: { value: 'deepseek' },
    })
    fireEvent.change(editor.getByLabelText(m.admin_provider_model_id(), { exact: true }), {
      target: { value: 'deepseek-flash' },
    })
    fireEvent.click(editor.getByRole('button', { name: m.admin_create_model() }))

    // 保存成功后页面回到列表
    await waitFor(() => expect(mocks.onSaved).toHaveBeenCalled())
    expect(mocks.saveAdminModel).toHaveBeenCalledWith({
      data: expect.objectContaining({ key: 'tool-model', supportsTools: true }),
    })
  })

  it('编辑时显示已保存的文本模型标记并可关闭，媒体模型不显示开关', async () => {
    const image = {
      ...textModel,
      id: 'image-model',
      key: 'image-model',
      displayName: null,
      kind: 'image' as const,
      provider: 'fal',
      providerModelId: 'fal-ai/flux/schnell',
      pricing: { mode: 'per_call', credits: 1 },
      supportsTools: false,
    }
    renderEditors([textModel, image])
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(textModel) }))
    const imageEditor = within(screen.getByRole('article', { name: m.admin_model_title(image) }))
    expect(imageEditor.queryByRole('switch', { name: m.admin_supports_tool_calls() })).toBeNull()

    const toggle = editor.getByRole('switch', { name: m.admin_supports_tool_calls() })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    fireEvent.click(editor.getByRole('button', { name: m.admin_save_changes() }))

    // 保存成功后页面回到列表
    await waitFor(() => expect(mocks.onSaved).toHaveBeenCalled())
    expect(mocks.saveAdminModel).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: textModel.id, supportsTools: false }),
    })
  })
})

describe('后台模型编辑器的显示名', () => {
  it('拒绝超过 60 个字符并允许保存 60 个字符', async () => {
    renderEditors([textModel])
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(textModel) }))
    const field = editor.getByRole<HTMLInputElement>('textbox', {
      name: m.admin_model_display_name(),
    })
    const save = editor.getByRole('button', { name: m.admin_save_changes() })

    fireEvent.change(field, { target: { value: '名'.repeat(61) } })
    fireEvent.click(save)
    expect(editor.getByRole('status').textContent).toBe(
      m.admin_model_display_name_too_long({ max: 60 }),
    )
    expect(mocks.saveAdminModel).not.toHaveBeenCalled()

    const displayName = '名'.repeat(60)
    fireEvent.change(field, { target: { value: displayName } })
    fireEvent.click(save)
    // 保存成功后页面回到列表
    await waitFor(() => expect(mocks.onSaved).toHaveBeenCalled())
    expect(mocks.saveAdminModel).toHaveBeenCalledWith({
      data: expect.objectContaining({ key: textModel.key, displayName }),
    })
  })

  it('回显已保存的显示名并可清空', async () => {
    renderEditors([textModel])
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(textModel) }))
    const field = editor.getByRole<HTMLInputElement>('textbox', {
      name: m.admin_model_display_name(),
    })
    expect(field.value).toBe(textModel.displayName)

    fireEvent.change(field, { target: { value: '' } })
    fireEvent.click(editor.getByRole('button', { name: m.admin_save_changes() }))
    // 保存成功后页面回到列表
    await waitFor(() => expect(mocks.onSaved).toHaveBeenCalled())
    expect(mocks.saveAdminModel).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: textModel.id, displayName: null }),
    })
  })
})

describe('后台模型编辑器的备用模型', () => {
  const option = (key: string, kind: 'text' | 'image', provider: string, enabled = true) => ({
    key,
    displayName: null,
    kind,
    provider,
    enabled,
    paramsSchema: null,
  })
  const options = [
    option('seedream-fal', 'image', 'fal'),
    option('seedream-fal-2', 'image', 'fal'),
    option('seedream-replicate', 'image', 'replicate', false),
    option('seedream-kie', 'image', 'kie'),
    option('gpt', 'text', 'openai'),
  ]
  const image = {
    ...textModel,
    id: 'image-model',
    key: 'seedream-fal',
    displayName: null,
    kind: 'image' as const,
    provider: 'fal',
    providerModelId: 'fal-ai/seedream',
    paramsSchema: {
      type: 'object',
      properties: { prompt: { type: 'string' }, image_size: { type: 'string' } },
      required: ['prompt'],
    },
    pricing: { mode: 'per_call', credits: 1 },
    supportsTools: false,
    fallbacks: [{ modelKey: 'seedream-replicate', paramMap: { image_size: 'size' } }],
  }

  it('下拉只列同类型、非自身、服务商与主模型及其他备用不同的模型（含已停用）', () => {
    const primary = { kind: 'image' as const, key: 'seedream-fal', provider: 'fal' }
    const keys = (value: { modelKey: string; params: [] }[], index: number) =>
      selectableFallbacks(options, primary, value, index).map(({ key }) => key)
    expect(keys([], 0)).toEqual(['seedream-replicate', 'seedream-kie'])
    const chosen = [
      { modelKey: 'seedream-replicate', params: [] as [] },
      { modelKey: '', params: [] as [] },
    ]
    expect(keys(chosen, 1)).toEqual(['seedream-kie'])
    // 已选中的模型即使不再符合条件也保留在选项中
    expect(keys([{ modelKey: 'seedream-fal-2', params: [] }], 0)).toEqual([
      'seedream-fal-2',
      'seedream-replicate',
      'seedream-kie',
    ])
  })

  it('保存载荷去掉空映射行，文本模型不带映射，有未选择的行时拒绝', () => {
    expect(
      fallbacksPayload('image', [
        {
          modelKey: 'b',
          params: [
            { from: ' image_size ', to: 'size' },
            { from: '', to: 'x' },
          ],
        },
        { modelKey: 'c', params: [] },
      ]),
    ).toEqual([{ modelKey: 'b', paramMap: { image_size: 'size' } }, { modelKey: 'c' }])
    expect(fallbacksPayload('text', [{ modelKey: 'b', params: [{ from: 'a', to: 'b' }] }])).toEqual(
      [{ modelKey: 'b' }],
    )
    expect(fallbacksPayload('image', [{ modelKey: '', params: [] }])).toBeUndefined()
  })

  it('回显已保存的备用与映射，编辑映射后随保存提交', async () => {
    renderEditors([image], options)
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(image) }))
    expect(
      editor.getByRole('combobox', { name: m.admin_fallback_n({ n: 1 }) }).textContent,
    ).toContain('seedream-replicate')
    const from = editor.getByRole<HTMLInputElement>('textbox', {
      name: m.admin_fallback_primary_param(),
    })
    expect(from.value).toBe('image_size')
    fireEvent.click(editor.getByRole('button', { name: m.admin_add_param_mapping() }))
    const [, newFrom] = editor.getAllByRole('textbox', { name: m.admin_fallback_primary_param() })
    const [, newTo] = editor.getAllByRole('textbox', { name: m.admin_fallback_target_param() })
    if (!newFrom || !newTo) throw new Error('mapping row missing')
    fireEvent.change(newFrom, { target: { value: 'num_images' } })
    fireEvent.change(newTo, { target: { value: 'n' } })
    fireEvent.click(editor.getByRole('button', { name: m.admin_save_changes() }))

    // 保存成功后页面回到列表
    await waitFor(() => expect(mocks.onSaved).toHaveBeenCalled())
    expect(mocks.saveAdminModel).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: image.id,
        fallbacks: [
          { modelKey: 'seedream-replicate', paramMap: { image_size: 'size', num_images: 'n' } },
        ],
      }),
    })
  })

  it('最多两个备用；空行阻止保存；服务端校验原因显示在表单上', async () => {
    renderEditors([image], options)
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(image) }))
    const add = editor.getByRole<HTMLButtonElement>('button', {
      name: m.admin_add_fallback_model(),
    })
    fireEvent.click(add)
    expect(add.disabled).toBe(true)
    fireEvent.click(editor.getByRole('button', { name: m.admin_save_changes() }))
    expect(editor.getByRole('status').textContent).toBe(m.admin_fallback_model_required())
    expect(mocks.saveAdminModel).not.toHaveBeenCalled()

    const [, removeSecond] = editor.getAllByRole('button', { name: m.admin_remove_fallback() })
    if (!removeSecond) throw new Error('second fallback missing')
    fireEvent.click(removeSecond)
    const reason = 'Fallback seedream-replicate is incompatible on parameter aspect_ratio'
    mocks.saveAdminModel.mockResolvedValueOnce({
      ok: false,
      error: 'MODEL_FALLBACK_INVALID',
      message: reason,
    })
    fireEvent.click(editor.getByRole('button', { name: m.admin_save_changes() }))
    await waitFor(() => expect(editor.getByRole('status').textContent).toBe(reason))
  })

  it('备用区实时显示兼容性报告：错误、不可表达取值与专属字段，改映射后更新', () => {
    const prompt = { type: 'string', 'x-standard': { param: 'prompt' } }
    const primary = {
      ...image,
      paramsSchema: {
        type: 'object',
        properties: {
          prompt,
          image_size: {
            type: 'string',
            enum: ['square', 'landscape_21_9'],
            'x-standard': {
              param: 'aspect_ratio',
              values: { square: '1:1', landscape_21_9: '21:9' },
            },
          },
          style: { type: 'string' },
        },
        required: ['prompt'],
      },
      fallbacks: [{ modelKey: 'seedream-replicate' }, { modelKey: 'seedream-kie' }],
    }
    const replicate = {
      ...option('seedream-replicate', 'image', 'replicate'),
      paramsSchema: {
        type: 'object',
        properties: {
          prompt,
          aspect_ratio: { type: 'string', enum: ['1:1'], 'x-standard': { param: 'aspect_ratio' } },
        },
        required: ['prompt'],
      },
    }
    const kie = {
      ...option('seedream-kie', 'image', 'kie'),
      paramsSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    }
    renderEditors([primary], [replicate, kie])
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(primary) }))
    expect(
      editor.getByText(
        m.admin_fallback_report_values({ param: 'image_size', values: 'landscape_21_9' }),
      ),
    ).toBeTruthy()
    expect(editor.getByText(m.admin_fallback_report_dropped({ fields: 'style' }))).toBeTruthy()
    expect(
      editor.getByText(
        m.admin_fallback_report_error({
          field: 'prompt',
          reason: 'the fallback has no prompt parameter',
        }),
      ),
    ).toBeTruthy()
    // 第二个备用加映射 prompt → text 后错误消失
    const [, addMapping] = editor.getAllByRole('button', { name: m.admin_add_param_mapping() })
    if (!addMapping) throw new Error('mapping button missing')
    fireEvent.click(addMapping)
    const [from] = editor.getAllByRole('textbox', { name: m.admin_fallback_primary_param() })
    const [to] = editor.getAllByRole('textbox', { name: m.admin_fallback_target_param() })
    if (!from || !to) throw new Error('mapping row missing')
    fireEvent.change(from, { target: { value: 'prompt' } })
    fireEvent.change(to, { target: { value: 'text' } })
    expect(editor.queryByText(/the fallback has no prompt parameter/)).toBeNull()
  })

  it('文本模型不显示参数映射', () => {
    renderEditors([{ ...textModel, fallbacks: [{ modelKey: 'gpt' }] }], options)
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(textModel) }))
    expect(editor.getByRole('combobox', { name: m.admin_fallback_n({ n: 1 }) })).toBeTruthy()
    expect(editor.queryByText(m.admin_fallback_param_map())).toBeNull()
  })
})

describe('后台模型编辑页的启用状态与参数报错', () => {
  it('「已启用」开关只在新建页出现，编辑页只有底部「禁用 / 启用」按钮', () => {
    renderEditors()
    const created = within(screen.getByRole('article', { name: m.admin_new_model() }))
    expect(created.getByRole('switch', { name: m.admin_enabled() })).toBeTruthy()
    cleanup()
    renderEditors([textModel])
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(textModel) }))
    expect(editor.queryByRole('switch', { name: m.admin_enabled() })).toBeNull()
    expect(editor.getByRole('button', { name: m.admin_disable() })).toBeTruthy()
  })

  it('点「禁用」后保存其他字段，提交的仍是禁用', async () => {
    renderEditors([textModel])
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(textModel) }))
    fireEvent.click(editor.getByRole('button', { name: m.admin_disable() }))
    await waitFor(() =>
      expect(editor.getByRole('status').textContent).toBe(m.admin_model_disabled_status()),
    )
    fireEvent.change(editor.getByRole('textbox', { name: m.admin_model_display_name() }), {
      target: { value: 'Renamed' },
    })
    fireEvent.click(editor.getByRole('button', { name: m.admin_save_changes() }))
    await waitFor(() => expect(mocks.onSaved).toHaveBeenCalled())
    expect(mocks.saveAdminModel).toHaveBeenCalledWith({
      data: expect.objectContaining({ displayName: 'Renamed', enabled: false }),
    })
  })

  it('参数结构错误按原因码显示后台文案，不显示校验器英文原文', () => {
    renderEditors([textModel])
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(textModel) }))
    fireEvent.change(editor.getByLabelText(m.admin_parameters_schema_json(), { exact: true }), {
      target: { value: '{' },
    })
    fireEvent.click(editor.getByRole('button', { name: m.admin_save_changes() }))
    expect(editor.getByRole('status').textContent).toBe(m.admin_params_schema_invalid_json())
    fireEvent.change(editor.getByLabelText(m.admin_parameters_schema_json(), { exact: true }), {
      target: { value: '{"x-text":{"tokensPerChar":0}}' },
    })
    fireEvent.click(editor.getByRole('button', { name: m.admin_save_changes() }))
    expect(editor.getByRole('status').textContent).toBe(
      m.admin_params_schema_text_config({ field: 'x-text.tokensPerChar' }),
    )
    expect(mocks.saveAdminModel).not.toHaveBeenCalled()
  })

  it('服务端返回的参数结构原因码同样显示后台文案', async () => {
    mocks.saveAdminModel.mockResolvedValueOnce({
      ok: false,
      error: 'PARAMS_SCHEMA_INVALID',
      message: 'server-side english message',
      details: { reason: 'media' },
    })
    renderEditors([textModel])
    const editor = within(screen.getByRole('article', { name: m.admin_model_title(textModel) }))
    fireEvent.click(editor.getByRole('button', { name: m.admin_save_changes() }))
    await waitFor(() =>
      expect(editor.getByRole('status').textContent).toBe(m.admin_params_schema_media()),
    )
  })
})

describe('后台模型列表', () => {
  function renderList(search: Record<string, unknown> = { offset: 0 }) {
    const Page = ModelsRoute.options.component
    if (!Page) throw new Error('Admin models route has no component')
    mocks.loaderData.mockReturnValue({ models: [textModel], hasMore: false })
    render(<Page />)
    return search
  }

  it('只有表格与新建入口，行内 key 链到编辑页，不渲染编辑卡', () => {
    renderList()
    expect(screen.getByRole('link', { name: m.admin_new_model() }).getAttribute('href')).toBe(
      '/admin/models/new',
    )
    expect(screen.getByRole('link', { name: textModel.key }).getAttribute('href')).toBe(
      '/admin/models/$id',
    )
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('类型筛选默认「全部」，点应用不带 kind', async () => {
    renderList()
    const kind = screen.getByRole('combobox', { name: m.admin_model_type() })
    expect(kind.textContent).toContain(m.admin_all())
    fireEvent.click(screen.getByRole('button', { name: m.admin_apply() }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalled())
    const [{ search }] = mocks.navigate.mock.calls.at(-1) as [{ search: Record<string, unknown> }]
    expect(search).toEqual({ offset: 0 })
  })

  it('点行的类型单元格进编辑页', () => {
    renderList()
    fireEvent.click(screen.getByRole('cell', { name: m.admin_text() }))
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/admin/models/$id',
      params: { id: textModel.id },
    })
  })
})
