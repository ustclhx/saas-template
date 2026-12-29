import type { PluginOption } from 'vite'
import { expect, it, vi } from 'vitest'

vi.mock('./vite-plugins.project.ts', () => ({
  projectVitePlugins: (target: string) => [{ name: `project:${target}` }],
}))

const { sitePlugins } = await import('./vite-shared.ts')

const names = (plugins: PluginOption[]) =>
  ((plugins as unknown[]).flat(5) as { name?: string }[]).map((plugin) => plugin?.name)

it('项目自有插件进入 Cloudflare 与自托管两种构建', () => {
  expect(names(sitePlugins())).toContain('project:cloudflare')
  expect(names(sitePlugins('server.node.ts', 'node'))).toContain('project:node')
})
