// QR Code encoder (ISO/IEC 18004): byte mode, error correction level M, versions 1 to 40, with no dependency.
// It runs on the server (the `QrCode` component renders an SVG), so its size never reaches a browser.

const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28]
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49]
// The two format bits of level M.
const LEVEL_M_BITS = 0
const MAX_VERSION = 40

export type QrMatrix = boolean[][]

function alignPositions(version: number): number[] {
  if (version === 1)
    return []
  const count = Math.floor(version / 7) + 2
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2
  const out = [6]
  for (let pos = version * 4 + 10; out.length < count; pos -= step)
    out.splice(1, 0, pos)
  return out
}

function rawModules(version: number): number {
  let n = (16 * version + 128) * version + 64
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2
    n -= (25 * align - 10) * align - 55
    if (version >= 7)
      n -= 36
  }
  return n
}

const dataCodewords = (version: number): number => Math.floor(rawModules(version) / 8) - ECC_PER_BLOCK[version]! * BLOCKS[version]!

function gfMul(a: number, b: number): number {
  let r = 0
  for (let i = 7; i >= 0; i--) {
    r = (r << 1) ^ ((r >>> 7) * 0x11D)
    r ^= ((b >>> i) & 1) * a
  }
  return r
}

function rsRemainder(data: readonly number[], degree: number): number[] {
  const divisor: number[] = Array.from({ length: degree }, () => 0)
  divisor[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      divisor[j] = gfMul(divisor[j]!, root) ^ (divisor[j + 1] ?? 0)
    }
    root = gfMul(root, 2)
  }
  const result: number[] = Array.from({ length: degree }, () => 0)
  for (const byte of data) {
    const factor = byte ^ result.shift()!
    result.push(0)
    for (let i = 0; i < degree; i++)
      result[i] = result[i]! ^ gfMul(divisor[i]!, factor)
  }
  return result
}

function bitsFor(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = []
  const push = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i--)
      bits.push((value >>> i) & 1)
  }
  push(0b0100, 4)
  push(bytes.length, version < 10 ? 8 : 16)
  for (const byte of bytes)
    push(byte, 8)
  const capacity = dataCodewords(version) * 8
  push(0, Math.min(4, capacity - bits.length))
  push(0, (8 - bits.length % 8) % 8)
  for (let pad = 0xEC; bits.length < capacity; pad ^= 0xEC ^ 0x11)
    push(pad, 8)
  return bits
}

function interleave(data: readonly number[], version: number): number[] {
  const blocks = BLOCKS[version]!
  const eccLen = ECC_PER_BLOCK[version]!
  const raw = Math.floor(rawModules(version) / 8)
  const short = blocks - raw % blocks
  const shortLen = Math.floor(raw / blocks)
  const parts: number[][] = []
  const eccs: number[][] = []
  for (let i = 0, at = 0; i < blocks; i++) {
    const take = shortLen - eccLen + (i < short ? 0 : 1)
    const block = data.slice(at, at + take)
    at += take
    parts.push(block)
    eccs.push(rsRemainder(block, eccLen))
  }
  const out: number[] = []
  for (let i = 0; i <= shortLen - eccLen; i++) {
    for (const block of parts) {
      if (i < block.length)
        out.push(block[i]!)
    }
  }
  for (let i = 0; i < eccLen; i++) {
    for (const ecc of eccs)
      out.push(ecc[i]!)
  }
  return out
}

class Grid {
  readonly size: number
  readonly cells: boolean[][]
  readonly fixed: boolean[][]

  constructor(readonly version: number) {
    this.size = version * 4 + 17
    this.cells = Array.from({ length: this.size }, () => Array.from({ length: this.size }, () => false))
    this.fixed = Array.from({ length: this.size }, () => Array.from({ length: this.size }, () => false))
    this.drawFunctions()
  }

  private set(x: number, y: number, dark: boolean): void {
    this.cells[y]![x] = dark
    this.fixed[y]![x] = true
  }

  private finder(cx: number, cy: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx
        const y = cy + dy
        if (x >= 0 && x < this.size && y >= 0 && y < this.size)
          this.set(x, y, Math.max(Math.abs(dx), Math.abs(dy)) !== 2 && Math.max(Math.abs(dx), Math.abs(dy)) !== 4)
      }
    }
  }

  private drawFunctions(): void {
    const { size, version } = this
    for (let i = 0; i < size; i++) {
      this.set(6, i, i % 2 === 0)
      this.set(i, 6, i % 2 === 0)
    }
    this.finder(3, 3)
    this.finder(size - 4, 3)
    this.finder(3, size - 4)
    const align = alignPositions(version)
    for (let i = 0; i < align.length; i++) {
      for (let j = 0; j < align.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0))
          continue
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++)
            this.set(align[i]! + dx, align[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
        }
      }
    }
    this.drawFormat(0)
    if (version >= 7) {
      let rem = version
      for (let i = 0; i < 12; i++)
        rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25)
      const bits = (version << 12) | rem
      for (let i = 0; i < 18; i++) {
        const dark = ((bits >>> i) & 1) === 1
        const a = size - 11 + i % 3
        const b = Math.floor(i / 3)
        this.set(a, b, dark)
        this.set(b, a, dark)
      }
    }
  }

  drawFormat(mask: number): void {
    const data = (LEVEL_M_BITS << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i++)
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    const bit = (i: number): boolean => ((bits >>> i) & 1) === 1
    const { size } = this
    for (let i = 0; i <= 5; i++)
      this.set(8, i, bit(i))
    this.set(8, 7, bit(6))
    this.set(8, 8, bit(7))
    this.set(7, 8, bit(8))
    for (let i = 9; i < 15; i++)
      this.set(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++)
      this.set(size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++)
      this.set(8, size - 15 + i, bit(i))
    this.set(8, size - 8, true)
  }

  place(codewords: readonly number[]): void {
    const { size } = this
    let i = 0
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6)
        right = 5
      for (let vert = 0; vert < size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j
          const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert
          if (!this.fixed[y]![x] && i < codewords.length * 8) {
            this.cells[y]![x] = ((codewords[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1
            i++
          }
        }
      }
    }
  }

  mask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        if (!this.fixed[y]![x] && MASKS[mask]!(x, y))
          this.cells[y]![x] = !this.cells[y]![x]
      }
    }
  }

  penalty(): number {
    const { size, cells } = this
    let score = 0
    const lines: string[] = []
    for (let a = 0; a < size; a++) {
      let row = ''
      let col = ''
      for (let b = 0; b < size; b++) {
        row += cells[a]![b] ? '1' : '0'
        col += cells[b]![a] ? '1' : '0'
      }
      lines.push(row, col)
    }
    for (const line of lines) {
      for (const run of line.match(/0{5,}|1{5,}/g) ?? [])
        score += run.length - 2
      score += 40 * (line.match(/(?=10111010000|00001011101)/g)?.length ?? 0)
    }
    let dark = 0
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (cells[y]![x])
          dark++
        if (x + 1 < size && y + 1 < size && cells[y]![x] === cells[y]![x + 1] && cells[y]![x] === cells[y + 1]![x] && cells[y]![x] === cells[y + 1]![x + 1])
          score += 3
      }
    }
    const total = size * size
    return score + Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10
  }
}

const MASKS: ReadonlyArray<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  x => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => x * y % 2 + x * y % 3 === 0,
  (x, y) => (x * y % 2 + x * y % 3) % 2 === 0,
  (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0,
]

/** The module matrix (`true` is dark) of `value` in UTF-8, without the quiet zone. `mask` forces one of the 8 masks, for tests. */
export function encodeQr(value: string, mask?: number): QrMatrix {
  const bytes = new TextEncoder().encode(value)
  let version = 1
  // Bits needed: mode and count, the bytes, no terminator.
  while (version <= MAX_VERSION && 4 + (version < 10 ? 8 : 16) + bytes.length * 8 > dataCodewords(version) * 8)
    version++
  if (version > MAX_VERSION)
    throw new Error(`prunelle: QrCode value of ${bytes.length} bytes does not fit a QR code (at most ${(dataCodewords(MAX_VERSION) * 8 - 20) >> 3} bytes at level M): shorten it`)
  const bits = bitsFor(bytes, version)
  const data = Array.from({ length: bits.length / 8 }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8).join(''), 2))
  const codewords = interleave(data, version)

  const grid = new Grid(version)
  grid.place(codewords)
  let best = mask ?? 0
  if (mask === undefined) {
    let lowest = Infinity
    for (let m = 0; m < 8; m++) {
      grid.mask(m)
      grid.drawFormat(m)
      const score = grid.penalty()
      grid.mask(m)
      if (score < lowest) {
        lowest = score
        best = m
      }
    }
  }
  grid.mask(best)
  grid.drawFormat(best)
  return grid.cells
}
