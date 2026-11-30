import { CommandPalette } from '@prunellejs/ui'

export interface SearchDocItem {
  id: string
  label: string
  href: string
  section: string
}

export function SearchIsland({ items }: { items: SearchDocItem[] }) {
  return (
    <CommandPalette
      $hydrate="interaction"
      triggerLabel="Search"
      inputLabel="Search chapters"
      placeholder="Jump to a chapter…"
      items={items.map(item => ({
        id: item.id,
        label: item.label,
        description: item.section,
        href: item.href,
      }))}
    />
  )
}
