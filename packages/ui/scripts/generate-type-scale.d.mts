import type { TypeScalePair, TypeScaleVariant } from '../src/lib/type-scale.ts'

type TypeStyles = Record<string, Record<TypeScaleVariant, TypeScalePair>>

export declare const TYPE_SCALE_FILE: string
export declare function renderTypeClasses(typeStyles: TypeStyles): string
export declare function withGeneratedBlock(source: string, typeStyles: TypeStyles): string
