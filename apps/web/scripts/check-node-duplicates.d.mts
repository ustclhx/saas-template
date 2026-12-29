export function findDuplicateSources(
  serverDir: string,
  repoRoot: string,
): { checked: number; duplicates: { file: string; outputs: string[] }[] }
