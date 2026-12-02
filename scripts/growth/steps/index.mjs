import { adminTokenStep } from './admin-token.mjs'
import { bingStep } from './bing.mjs'
import { cloudflareDnsStep } from './cloudflare-dns.mjs'
import { gscStep } from './gsc.mjs'
import { indexnowStep } from './indexnow.mjs'
import { manifestStep } from './manifest.mjs'
import { plausibleStep } from './plausible.mjs'
import { pvuvStep } from './pvuv.mjs'

/** 注册表顺序即运行顺序（add-growth-autoprovision 决策 2）。各组只改自己的步骤文件，不改这里的顺序。 */
export const REGISTRY = [
  adminTokenStep,
  plausibleStep,
  pvuvStep,
  cloudflareDnsStep,
  gscStep,
  bingStep,
  indexnowStep,
  manifestStep,
]
