declare namespace Cloudflare {
  interface Env {
    AI_MEDIA_WORKFLOW: Workflow<
      import('../../../plugins/media/src/jobs/media-runner.ts').AiMediaParams
    >
    /** migrator 账号的连接（vitest.config.ts）：audit_log 对 app 只追加，测试清理审计行用它 */
    HYPERDRIVE_MIGRATOR: Hyperdrive
  }
}

/** 测试里按原文读迁移 SQL 与升级核验 SQL（vite 的 ?raw 导入），与运行时规则对拍 */
declare module '*.sql?raw' {
  const text: string
  export default text
}

interface ImportMeta {
  glob<T>(
    pattern: string,
    options: { query: '?raw'; import: 'default'; eager: true },
  ): Record<string, T>
}
