export interface CopyLabels {
  readonly copy: string
  readonly copied: string
  readonly failed: string
}

export const LABELS: CopyLabels = {
  copy: 'Copy',
  copied: 'Copied',
  failed: 'Copy failed',
}
