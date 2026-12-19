export function validateManifest(pkg: Record<string, unknown>): string[]
export function checkDirectory(rootDir: string): {
  ok: boolean
  problems: string[]
  notes: string[]
}
