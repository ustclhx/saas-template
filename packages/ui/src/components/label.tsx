import { Label as LabelPrimitive } from 'radix-ui'
import type { ComponentProps } from 'react'
import { cn } from '../lib/utils.ts'

export function Label({ className, ...props }: ComponentProps<typeof LabelPrimitive.Root>) {
  return (
    <LabelPrimitive.Root
      data-slot="label"
      className={cn(
        'flex select-none items-center gap-2 font-medium text-body leading-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50',
        // 模板改动：包住 Checkbox 的整行在触屏（粗指针）上行高不小于 44（与 touchRowClass 同值，带 has- 条件）；
        // 不含复选框的 Label 不变
        'pointer-coarse:has-[[data-slot=checkbox]]:min-h-11',
        className,
      )}
      {...props}
    />
  )
}
