import type { Plugin } from 'vite'

/** 打包器给自己的运行时（模块互操作的几个小函数）用的模块编号 */
export const BUNDLER_RUNTIME_MODULE = '\0rolldown/runtime.js'

/**
 * 指定了分块时，打包器的运行时单独成一个文件，它没有源码，打包器也就不给 sourcemap。客户端包检查
 * （check-client-server-only.mjs）按 sourcemap 核对来源，不认文件名与内容，所以在这里补上：
 * 只有打包器自己报告「这个文件里只有运行时」才补，混进了别的模块就不补，检查照样会失败。
 */
export function bundlerRuntimeMap(): Plugin {
  return {
    name: 'saas:bundler-runtime-map',
    apply: 'build',
    applyToEnvironment: ({ name }) => name === 'client',
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type !== 'chunk' || file.map) continue
        if (file.moduleIds.length !== 1 || file.moduleIds[0] !== BUNDLER_RUNTIME_MODULE) continue
        this.emitFile({
          type: 'asset',
          fileName: `${file.fileName}.map`,
          source: JSON.stringify({
            version: 3,
            file: file.fileName.split('/').at(-1),
            names: [],
            sources: ['rolldown/runtime.js'],
            sourcesContent: [file.code],
            mappings: 'AAAA',
          }),
        })
      }
    },
  }
}
