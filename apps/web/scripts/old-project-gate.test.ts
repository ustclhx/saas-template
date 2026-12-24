import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { assertNoOldProjectGate } from './old-project-gate.ts'

it('仓库里没有旧闸门文件时照常构建', () => {
  expect(() => assertNoOldProjectGate()).not.toThrow()
})

it('还留着旧闸门文件时停止，并写明每类规则移到哪里', () => {
  const stop = () => assertNoOldProjectGate(fileURLToPath(import.meta.url))
  for (const text of [
    'src/front/project.ts',
    'gateProjectRequest',
    'staticFirst',
    'Response.redirect',
    'new Request',
    'withResponseHeaders',
    'finalizeResponse',
    '_headers',
  ])
    expect(stop).toThrow(text)
})
