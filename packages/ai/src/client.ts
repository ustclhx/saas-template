// 浏览器可用的入口：只含纯函数与类型，不引入数据库与模型实例（入口 `.` 会经 models.ts 引入 @saas/db）。
// 用于前端的预计消耗显示与输入估算；与服务端共用同一份计算，避免口径不一致。

export { MAX_MODEL_FALLBACKS, type ModelFallback } from './failover/fallbacks.ts'
export {
  convertFallbackParams,
  type FallbackConversion,
  type FallbackReportError,
  type FallbackReportPrimary,
  type FallbackRoute,
  type FallbackUnsupportedValues,
  fallbackRoutes,
  type MediaFallbackReport,
  mediaFallbackReport,
  withImplicitUnits,
} from './media/fallback-report.ts'
export {
  createMediaParamsValidator,
  type MediaParams,
  type MediaProperty,
  type MediaSchema,
  mediaUnitsValue,
  parseMediaSchema,
} from './media/params.ts'
export {
  fixedDurationOf,
  fromStandard,
  isStandardMediaParam,
  isStandardValue,
  mapFallbackMediaParams,
  STANDARD_MEDIA_PARAM_NAMES,
  STANDARD_MEDIA_PARAMS,
  STANDARD_UNITS_PARAM,
  type StandardMapping,
  type StandardMediaParam,
  type StandardMediaParams,
  type StandardRound,
  type StandardValue,
  standardFieldOf,
  standardFields,
  standardUnits,
  toStandard,
  type UnmappedValue,
  type UnsupportedValue,
} from './media/standard.ts'
export {
  type CreditsEstimateInput,
  DEFAULT_MIN_CHARGE,
  estimateCredits,
  type Pricing,
} from './pricing.ts'
export {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_TOKENS_PER_CHAR,
  estimateInputTokens,
  estimateTextTokens,
  textModelConfigSchema,
} from './text/budget.ts'
