/** @jsxImportSource prunelle */
// Accessible Tabs primitive with roving arrow-key + Home/End keyboard navigation.

import type { PrunelleChild } from 'prunelle'
import { nextUiId } from './behaviors'
import { createTabs } from './tabs-state'

export interface TabDef {
  id: string
  label: string
  content: PrunelleChild
}

export interface TabsProps {
  id?: string | undefined
  items: TabDef[]
  defaultValue?: string | undefined
  label?: string | undefined
  class?: string | undefined
}

export function Tabs(props: TabsProps) {
  const baseId = props.id ?? nextUiId('pru-tabs')
  const tabs = createTabs(props.defaultValue ?? props.items[0]?.id ?? '')

  return (
    <div data-ui="tabs" class={props.class}>
      <div data-part="list" role="tablist" aria-label={props.label}>
        {props.items.map(item => (
          <button
            key={item.id}
            id={`${baseId}-tab-${item.id}`}
            data-part="trigger"
            data-state={tabs.isActive(item.id) ? 'active' : 'inactive'}
            role="tab"
            type="button"
            aria-selected={tabs.isActive(item.id) ? 'true' : 'false'}
            aria-controls={`${baseId}-panel-${item.id}`}
            tabIndex={tabs.isActive(item.id) ? 0 : -1}
            onClick={() => tabs.select(item.id)}
            onKeyDown={e => tabs.onKeyDown(e, props.items.map(i => i.id))}
          >
            {item.label}
          </button>
        ))}
      </div>
      {props.items.map(item => (
        <div
          key={item.id}
          id={`${baseId}-panel-${item.id}`}
          data-part="panel"
          data-state={tabs.isActive(item.id) ? 'active' : 'inactive'}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-${item.id}`}
          tabIndex={0}
          hidden={!tabs.isActive(item.id)}
        >
          {item.content}
        </div>
      ))}
    </div>
  )
}
