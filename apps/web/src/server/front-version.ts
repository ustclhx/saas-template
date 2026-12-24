// 放在 server/ 而不是 front/：主 Worker 入口、健康接口与运行时类型都要用，而自托管只裁掉 front/。
/** 前置转给主 Worker 的版本信息，由健康接口回报，供发布后核对两个 Worker 的版本 */
export const FRONT_VERSION_HEADER = 'x-front-version'

export interface FrontVersion {
  version: string
  workerVersionId?: string
}

export const formatFrontVersion = ({ version, workerVersionId }: FrontVersion): string =>
  new URLSearchParams({ version, ...(workerVersionId && { workerVersionId }) }).toString()

/** 没有该头或格式不对时返回 null */
export function parseFrontVersion(value: string | null): FrontVersion | null {
  const fields = new URLSearchParams(value ?? '')
  const version = fields.get('version')
  const workerVersionId = fields.get('workerVersionId')
  return version ? { version, ...(workerVersionId && { workerVersionId }) } : null
}
