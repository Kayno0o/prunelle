/** @jsxImportSource prunelle */
// Zero-JS route-backed navigation tabs (`<nav>` of `<a href>` links styled with the `tabs` grammar part).

import type { PrunelleChild } from 'prunelle'

export interface NavTabDef {
  href: string
  label: PrunelleChild
  current?: boolean | undefined
}

export interface NavTabsProps {
  items: NavTabDef[]
  label?: string | undefined
  class?: string | undefined
}

export function NavTabs(props: NavTabsProps) {
  return (
    <nav data-ui="tabs" class={props.class} aria-label={props.label}>
      <div data-part="list">
        {props.items.map(item => (
          <a
            key={item.href}
            href={item.href}
            data-part="trigger"
            data-state={item.current ? 'active' : 'inactive'}
            aria-current={item.current ? 'page' : undefined}
          >
            {item.label}
          </a>
        ))}
      </div>
    </nav>
  )
}
