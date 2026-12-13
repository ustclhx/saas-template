/** Node 单元测试替身：导入 @saas/platform/cloudflare（如真实 KV 适配器）时只用到这个错误类型。 */
export class NonRetryableError extends Error {}
