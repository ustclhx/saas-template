// 时间范围切换（7 / 30 / 90 天等）：一组互斥的按钮，当前项 aria-pressed。文字由调用方传入。

export interface RangeOption<T extends string> {
  readonly value: T
  readonly label: string
}

export interface RangeTabsProps<T extends string> {
  /** 整组的无障碍名称，如「时间范围」 */
  readonly label: string
  readonly options: readonly RangeOption<T>[]
  readonly value: T
  readonly onChange: (value: T) => void
  readonly className?: string
}

export function RangeTabs<T extends string>(props: RangeTabsProps<T>) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: 一排切换按钮（设计稿同款），fieldset 的默认边框与 legend 布局不适用
    <div
      role="group"
      aria-label={props.label}
      className={props.className ? `sc-range ${props.className}` : 'sc-range'}
    >
      {props.options.map((option) => (
        <button
          key={option.value}
          type="button"
          className="sc-range-option"
          aria-pressed={option.value === props.value}
          onClick={() => {
            if (option.value !== props.value) props.onChange(option.value)
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
