// The migration as a function, for a script or a test; the command is `bunx @prunellejs/upgrade`.

export { runUpgrade } from './cli'
export { notAnApp, upgradeProject } from './upgrade'
export type { UpgradeResult } from './upgrade'
