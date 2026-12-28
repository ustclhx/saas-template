/** 前置的 services 是否恰好一条指向主 Worker 的 MAIN；返回问题文字，null 表示通过 */
export function mainBindingProblem(services: unknown, mainName: string | undefined): string | null
