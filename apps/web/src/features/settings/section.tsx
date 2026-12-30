import { type ReactNode, useId } from 'react'

/** 账户页的一个区块：底色、边框、标题与行距只在这里定，各区块共用 */
export function Section({
  title,
  children,
  testId,
}: {
  readonly title: string
  readonly children: ReactNode
  readonly testId?: string
}) {
  const id = useId()
  return (
    <section
      aria-labelledby={id}
      data-testid={testId}
      className="space-y-4 rounded-xl border bg-card p-6 shadow-sm [&_form]:grid [&_form]:gap-4 [&_form_p]:grid [&_form_p]:gap-2"
    >
      <h2 id={id} className="font-semibold text-title">
        {title}
      </h2>
      {children}
    </section>
  )
}
