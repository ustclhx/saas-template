export function findDuplicateSources(
  serverDir: string,
  repoRoot: string,
): {
  checked: number
  unverifiable: { output: string; reason: string }[]
  duplicates: { file: string; outputs: string[] }[]
}
