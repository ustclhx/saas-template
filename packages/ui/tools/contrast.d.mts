// contrast.mjs 的类型声明：packages/ui 的 tsconfig 不开 allowJs，测试经此获得类型。
export type Vars = Record<string, string>
export type Rgba = [number, number, number, number]

export declare class ColorParseError extends Error {
  constructor(message: string, variable: string | null, value: string | undefined)
  /** 取值无法解析（或未定义）的变量；直接解析字面量时为 null */
  variable: string | null
  value: string | undefined
}

export interface Check {
  name: string
  fgVar: string
  bgVar: string
  min: number
  ratio?: number
  error?: ColorParseError
}

export declare function stripComments(css: string): string
export declare function block(css: string, selector: string): Vars
export declare function declarations(body: string): Vars
export declare function parse(
  value: string,
  vars: Vars,
  depth?: number,
  owner?: string | null,
): Rgba
export declare function mixOklab(a: Rgba, p: number, b: Rgba): Rgba
export declare function mixSrgb(a: Rgba, p: number, b: Rgba): Rgba
export declare function over(top: Rgba, bottom: Rgba): Rgba
export declare function contrast(fg: Rgba, bg: Rgba, backdrop?: Rgba): number
export declare function splitTopLevel(text: string, separator: string): string[]
export declare function badgeColorsFromSource(source: string): Record<string, string>
export interface StatusTone {
  fg: string
  bg: string | null
  light: number
  dark: number
  hover: boolean
}
export declare function statusTonesFromSource(source: string): Record<string, StatusTone>
export declare function checks(
  vars: Vars,
  mode: 'light' | 'dark',
  badgeColors: Record<string, string>,
  statusTones: Record<string, StatusTone>,
): Check[]
