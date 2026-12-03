/** @jsxImportSource prunelle */
// Zero-JS static & native-platform primitives (`0 KB` client JS!) split from static.tsx so islands using only Field/Button/Notice don't bundle unused templates.

import type { PrunelleChild } from 'prunelle'
import type { ButtonVariant, SpaceValue, Tone, TrackValue } from './static'
import { layoutStyle, restProps } from './static'

const SPACE_TOKENS = new Set<string>(['none', '2xs', 'xs', 'sm', 'md', 'lg', 'xl', '2xl'])
const TRACK_TOKENS = new Set<string>(['xs', 'sm', 'md', 'lg', 'xl'])
const isSpaceToken = (v: string | undefined): boolean => v !== undefined && SPACE_TOKENS.has(v)
const isTrackToken = (v: string | undefined): boolean => v !== undefined && TRACK_TOKENS.has(v)

export function Badge(props: BoxProps & { tone?: Tone | undefined }) {
  const rest = restProps(props, ['tone', 'class'])
  return <span data-ui="badge" data-tone={props.tone} class={props.class} {...rest}>{props.children}</span>
}

export function Grid(props: BoxProps & { min?: TrackValue | undefined, gap?: SpaceValue | undefined }) {
  const rest = restProps(props, ['min', 'gap', 'class', 'style'])
  return (
    <div
      data-layout="grid"
      data-min={isTrackToken(props.min) ? props.min : undefined}
      data-gap={isSpaceToken(props.gap) ? props.gap : undefined}
      style={layoutStyle({
        '--ui-min': isTrackToken(props.min) ? undefined : props.min,
        '--ui-gap': isSpaceToken(props.gap) ? undefined : props.gap,
      }, props.style)}
      class={props.class}
      {...rest}
    >
      {props.children}
    </div>
  )
}

export function Sidebar(props: BoxProps & { side?: TrackValue | undefined, gap?: SpaceValue | undefined }) {
  const rest = restProps(props, ['side', 'gap', 'class', 'style'])
  return (
    <div
      data-layout="sidebar"
      data-side={isTrackToken(props.side) ? props.side : undefined}
      data-gap={isSpaceToken(props.gap) ? props.gap : undefined}
      style={layoutStyle({
        '--ui-side': isTrackToken(props.side) ? undefined : props.side,
        '--ui-gap': isSpaceToken(props.gap) ? undefined : props.gap,
      }, props.style)}
      class={props.class}
      {...rest}
    >
      {props.children}
    </div>
  )
}

export function Split(props: BoxProps & { gap?: SpaceValue | undefined }) {
  const rest = restProps(props, ['gap', 'class', 'style'])
  return (
    <div
      data-layout="split"
      data-gap={isSpaceToken(props.gap) ? props.gap : undefined}
      style={layoutStyle({ '--ui-gap': isSpaceToken(props.gap) ? undefined : props.gap }, props.style)}
      class={props.class}
      {...rest}
    >
      {props.children}
    </div>
  )
}

interface BoxProps {
  class?: string | undefined
  children?: PrunelleChild | undefined
  [attr: string]: unknown
}

export function Card(props: BoxProps) {
  const rest = restProps(props, ['class'])
  return <section data-ui="card" class={props.class} {...rest}>{props.children}</section>
}

export function CardHeader(props: BoxProps) {
  const rest = restProps(props, ['class'])
  return <header data-part="header" class={props.class} {...rest}>{props.children}</header>
}

export function CardBody(props: BoxProps) {
  const rest = restProps(props, ['class'])
  return <div data-part="body" class={props.class} {...rest}>{props.children}</div>
}

export function CardFooter(props: BoxProps) {
  const rest = restProps(props, ['class'])
  return <footer data-part="footer" class={props.class} {...rest}>{props.children}</footer>
}

/** Zero-JS native `<details>` accordion (`name` enables exclusive mode natively in the browser). */
export function Accordion(props: BoxProps) {
  const rest = restProps(props, ['class'])
  return <div data-ui="accordion" class={props.class} {...rest}>{props.children}</div>
}

export function AccordionItem(props: { title: string, group?: string | undefined, open?: boolean | undefined, children?: PrunelleChild | undefined, [attr: string]: unknown }) {
  const rest = restProps(props, ['title', 'group', 'open'])
  return (
    <details name={props.group} open={props.open} {...rest}>
      <summary data-part="trigger">{props.title}</summary>
      <div data-part="content">{props.children}</div>
    </details>
  )
}

/** Zero-JS native Popover API trigger + anchored popover panel (`0 KB` client JS!). */
export interface PopoverProps {
  id: string
  triggerLabel: string
  triggerVariant?: ButtonVariant | undefined
  children?: PrunelleChild | undefined
}

export function Popover(props: PopoverProps) {
  return (
    <>
      <button
        data-ui="button"
        data-variant={props.triggerVariant ?? 'outline'}
        type="button"
        popovertarget={props.id}
      >
        {props.triggerLabel}
      </button>
      <div
        id={props.id}
        data-ui="popover"
        popover="auto"
      >
        {props.children}
      </div>
    </>
  )
}

// ---- Zero-JS native form controls (`0 KB` client JS!) ----

export interface CheckControlProps {
  id?: string | undefined
  name?: string | undefined
  value?: string | undefined
  /** Text or markup (a link to the privacy policy); it sits inside the wrapping `<label>`, so it names the control. */
  label: PrunelleChild
  checked?: boolean | undefined
  disabled?: boolean | undefined
  class?: string | undefined
  [attr: string]: unknown
}

export function Checkbox(props: CheckControlProps) {
  const rest = restProps(props, ['id', 'name', 'value', 'label', 'checked', 'disabled', 'class'])
  return (
    <label data-ui="checkbox" data-disabled={props.disabled ? 'true' : undefined} class={props.class}>
      <input id={props.id} type="checkbox" name={props.name} value={props.value} checked={props.checked} disabled={props.disabled} {...rest} />
      <span data-part="label">{props.label}</span>
    </label>
  )
}

export function Switch(props: CheckControlProps) {
  const rest = restProps(props, ['id', 'name', 'value', 'label', 'checked', 'disabled', 'class'])
  return (
    <label data-ui="switch" data-disabled={props.disabled ? 'true' : undefined} class={props.class}>
      <input id={props.id} type="checkbox" role="switch" name={props.name} value={props.value} checked={props.checked} disabled={props.disabled} {...rest} />
      <span data-part="track" aria-hidden="true" />
      <span data-part="label">{props.label}</span>
    </label>
  )
}

export interface RadioOption {
  value: string
  label: PrunelleChild
  hint?: string | undefined
  disabled?: boolean | undefined
}

export interface RadioGroupProps {
  name: string
  legend?: string | undefined
  options: RadioOption[]
  defaultValue?: string | undefined
  class?: string | undefined
}

export function RadioGroup(props: RadioGroupProps) {
  return (
    <fieldset data-ui="radio-group" class={props.class}>
      {props.legend && <legend data-part="legend">{props.legend}</legend>}
      <div data-part="options">
        {props.options.map(opt => (
          <label key={opt.value} data-part="option" data-disabled={opt.disabled ? 'true' : undefined}>
            <input
              type="radio"
              name={props.name}
              value={opt.value}
              checked={props.defaultValue === opt.value ? true : undefined}
              disabled={opt.disabled}
            />
            <span data-part="label">{opt.label}</span>
            {opt.hint && <span data-part="hint">{opt.hint}</span>}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

export interface ProgressProps {
  label: string
  /** Without one the bar is indeterminate: a loader. */
  value?: number | undefined
  max?: number | undefined
  class?: string | undefined
  [attr: string]: unknown
}

// The share done, rounded to the 5% step a grammar styles: a style attribute would break a CSP without 'unsafe-inline'.
const progressStep = (value: number, max: number): string => String(Math.round(Math.min(Math.max(value / max, 0), 1) * 20) * 5)

export function Progress(props: ProgressProps) {
  const rest = restProps(props, ['label', 'value', 'max', 'class'])
  return (
    <span data-ui="progress" data-value={props.value === undefined ? undefined : progressStep(props.value, props.max ?? 100)} class={props.class} {...rest}>
      <span data-part="eye" aria-hidden="true" />
      <progress value={props.value} max={props.value === undefined ? undefined : (props.max ?? 100)} aria-label={props.label} />
      <span data-part="label" aria-hidden="true">{props.label}</span>
    </span>
  )
}
