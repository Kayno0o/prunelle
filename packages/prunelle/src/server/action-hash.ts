/** Stable URL slug for a server action: lowercase export name + 8-char wyhash of `relFile#exportName`. */
export function actionHash(relFile: string, exportName: string): string {
  const h = Bun.hash.wyhash(`${relFile}#${exportName}`).toString(36)
  return `${exportName.toLowerCase()}-${h.slice(0, 8)}`
}
