import { PRODUCTS } from '../../../../shared/data'

// The products come from the server, as a SvelteKit page loads its data: they are rendered there and sent along for hydration.
export function load() {
  return { products: PRODUCTS }
}
