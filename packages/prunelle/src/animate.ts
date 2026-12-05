// `ref={animate()}`: an element fades (or slides, scales, collapses) in when an island adds it and out before the DOM drops it. The code stays in this module, so a page that never imports it pays 0 B; the first call patches `removeChild` once to hold a leaving element until its animation ends.

import { isHydrating, isMounting } from './dom/index'

export type AnimateEffect = 'fade' | 'slide' | 'scale' | 'collapse' | Keyframe[] | ((el: Element) => Keyframe[])
export interface AnimateOptions {
  /** Milliseconds, 200 by default. */
  duration?: number
  /** A CSS timing function, `ease` by default. */
  easing?: string
}

type Frames = Keyframe[] | ((el: Element) => Keyframe[])

const PRESETS: Record<string, Frames> = {
  fade: [{ opacity: 0 }, { opacity: 1 }],
  slide: [{ opacity: 0, transform: 'translateY(0.5rem)' }, { opacity: 1, transform: 'none' }],
  scale: [{ opacity: 0, transform: 'scale(0.95)' }, { opacity: 1, transform: 'none' }],
  collapse: el => [
    { opacity: 0, height: '0px', marginBlock: '0px', paddingBlock: '0px', overflow: 'hidden' },
    { opacity: 1, height: `${(el as HTMLElement).offsetHeight}px`, overflow: 'hidden' },
  ],
}

interface Config { frames: Frames, timing: { duration: number, easing: string } }

const resolveFrames = (frames: Frames, el: Element): Keyframe[] => (typeof frames === 'function' ? frames(el) : frames)

const configs = new WeakMap<Node, Config>()
// The elements held by a leave animation, each with the call that lets it go now.
const leaving = new Map<Node, () => void>()
let patched = false

const reduced = (): boolean => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

// Starts the leave animation of `child` and drops it from `parent` when it ends. False when it must go at once.
function leave(parent: Node, child: Node, drop: (child: Node) => void): boolean {
  const config = configs.get(child)
  // A hidden tab pauses its animations, so a row removed there would be held for good.
  if (config === undefined || child.parentNode !== parent || child.nodeType !== 1 || typeof (child as Element).animate !== 'function' || reduced() || document.hidden)
    return false
  if (leaving.has(child))
    return true
  const el = child as Element
  el.setAttribute('inert', '')
  const done = () => {
    if (!leaving.delete(child))
      return
    clearTimeout(timer)
    if (child.parentNode === parent)
      drop(child)
    else
      el.removeAttribute('inert')
    run.cancel()
  }
  const run = el.animate(resolveFrames(config.frames, el), { ...config.timing, direction: 'reverse', fill: 'forwards' })
  // Throttled timers still fire when the animation clock does not.
  const timer = setTimeout(done, config.timing.duration + 100)
  leaving.set(child, done)
  run.onfinish = run.oncancel = done
  return true
}

// A row or a panel that comes back while its previous element still leaves: the old one goes at once, so no id appears twice.
function dismissLeaving(el: Element): void {
  for (const [old, done] of leaving) {
    const same = el.id === '' ? (old as Element).id === '' && (old === el.previousSibling || old === el.nextSibling) : (old as Element).id === el.id
    if (old.parentNode === el.parentNode && (old as Element).localName === el.localName && same)
      done()
  }
}

function patch(): void {
  if (patched)
    return
  patched = true
  const { removeChild } = Node.prototype
  Node.prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
    if (!leave(this, child, c => removeChild.call(this, c)))
      removeChild.call(this, child)
    return child
  }
  // `parent.textContent = ''` is how a list clears itself, which would skip the animations of its rows.
  const text = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
  if (text?.set === undefined)
    return
  const { set } = text
  Object.defineProperty(Node.prototype, 'textContent', {
    ...text,
    set(this: Node, value: string | null) {
      if ((value === '' || value === null) && this.nodeType === 1) {
        for (let n = this.firstChild; n !== null; n = n.nextSibling) {
          if (!configs.has(n))
            continue
          for (let child = this.firstChild, next: ChildNode | null; child !== null; child = next) {
            next = child.nextSibling
            this.removeChild(child)
          }
          return
        }
      }
      set.call(this, value)
    },
  })
}

/**
 * A ref callback: `<li key={t.id} ref={animate('slide')}>`. The element animates in when an island adds it after hydration and out when a conditional or a list row removes it; with `prefers-reduced-motion: reduce` it appears and goes at once. `effect` is a preset, the keyframes of the enter (the leave plays them backwards), or a function of the element returning them.
 */
export function animate(effect: AnimateEffect = 'fade', options: AnimateOptions = {}): (el: Element) => void {
  const frames = typeof effect === 'string' ? PRESETS[effect] : effect
  if (frames === undefined) {
    throw new TypeError(process.env.NODE_ENV !== 'production'
      ? `prunelle: animate() got the unknown effect ${JSON.stringify(effect)}: use 'fade', 'slide', 'scale', 'collapse', keyframes or a function returning them.`
      : `prunelle: unknown animate ${String(effect)}`)
  }
  const timing = { duration: options.duration ?? 200, easing: options.easing ?? 'ease' }
  return (el) => {
    patch()
    configs.set(el, { frames, timing })
    // What the page rendered, or an island's first mount, does not animate in.
    if (isHydrating() || isMounting() || typeof el.animate !== 'function')
      return
    // The reconciler attaches the element right after its ref ran.
    queueMicrotask(() => {
      if (!el.isConnected)
        return
      dismissLeaving(el)
      if (!reduced())
        el.animate(resolveFrames(frames, el), timing)
    })
  }
}
