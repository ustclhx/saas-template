import { cn } from '@saas/ui'
import type { ReactNode } from 'react'

/** 区块的统一外框：标题、副标题与内容 */
export function Section({
  id,
  title,
  subtitle,
  className,
  children,
}: {
  id?: string
  title: string
  subtitle?: string
  className?: string
  children: ReactNode
}) {
  return (
    <section
      id={id}
      aria-labelledby={id && `${id}-title`}
      className={cn('py-16 md:py-24', className)}
    >
      <div className="mx-auto grid max-w-6xl gap-12 px-4 md:px-8">
        <div className="mx-auto grid max-w-2xl gap-3 text-center">
          <h2 id={id && `${id}-title`} className="font-bold text-display tracking-tight">
            {title}
          </h2>
          {subtitle && <p className="text-muted-foreground">{subtitle}</p>}
        </div>
        {children}
      </div>
    </section>
  )
}
