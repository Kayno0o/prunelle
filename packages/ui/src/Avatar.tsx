/** @jsxImportSource prunelle */
// prunelle-ignore-file rgesn/img-size
// The box is sized by CSS. The pragma is for apps that link this package from a workspace: a copy under node_modules is never checked. A third-party `src` is reported where the app gives it. The initials sit under the image, so an image that fails to load leaves them showing with no JS (a broken image with an empty `alt` draws nothing).

import type { Size } from './static'

export interface AvatarProps {
  /** The person's name: it names the avatar and gives the initials. */
  name: string
  src?: string | undefined
  size?: Size | undefined
  class?: string | undefined
}

const segmenter = new Intl.Segmenter()
const graphemes = (text: string) => Array.from(segmenter.segment(text), part => part.segment)

export function initialsOf(name: string): string {
  const letters = name.split(/\s+/).map(word => graphemes(word).find(grapheme => /\p{L}/u.test(grapheme))).filter(grapheme => grapheme !== undefined)
  const picked = letters.length > 1 ? [letters[0]!, letters.at(-1)!] : letters
  return picked.map(letter => graphemes(letter.toLocaleUpperCase())[0]!).join('') || '?'
}

export function Avatar(props: AvatarProps) {
  return (
    <span data-ui="avatar" data-size={props.size} class={props.class} role="img" aria-label={props.name}>
      <span data-part="initials" aria-hidden="true">{initialsOf(props.name)}</span>
      {props.src !== undefined && <img data-part="image" src={props.src} alt="" loading="lazy" decoding="async" />}
    </span>
  )
}
