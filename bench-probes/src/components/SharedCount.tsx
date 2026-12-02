import { shared } from '../shared-count'

export function SharedCount() {
  return <button class="counter" onClick={() => shared.value++}>Shared {shared.value}</button>
}
