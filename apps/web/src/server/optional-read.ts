/**
 * 根布局里可选数据（公告、模拟登录横幅）的读取截止时间。与定价共享缓存的读取截止（pricing-cache.server.ts）
 * 同为 500 ms：热库经 Hyperdrive 的单次读取通常在 100 ms 内，留出跨区网络余量；Neon 冷库唤醒和挂起的连接都在
 * 1 秒以上，超过 500 ms 基本可判为冷库，公开页不再为它等待。
 */
export const OPTIONAL_READ_DEADLINE_MS = 500

export type DeadlineResult<T> =
  | { readonly done: true; readonly value: T }
  | { readonly done: false }

/**
 * 在截止时间内等待 `read`。截止前失败照常抛出；超时返回 `{ done: false }`，`read` 不取消，
 * 调用方决定交给后台继续（runtime.background.waitUntil）还是放弃。
 */
export async function readWithin<T>(read: Promise<T>, ms: number): Promise<DeadlineResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
