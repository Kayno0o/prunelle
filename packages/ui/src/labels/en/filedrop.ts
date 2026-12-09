export interface FiledropLabels {
  readonly prompt: string
  /** `{files}` is the file names, or their count past three. */
  readonly selected: string
  readonly count: string
  /** `{name}` is the file name and `{max}` the size cap. */
  readonly tooLarge: string
  readonly wrongType: string
}

export const LABELS: FiledropLabels = {
  prompt: 'Drop files here, or choose them',
  selected: 'Selected: {files}',
  count: '{count} files',
  tooLarge: '{name} is larger than {max}.',
  wrongType: '{name} is not an accepted type.',
}
