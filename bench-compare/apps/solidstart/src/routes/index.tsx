import { createAsync, query } from '@solidjs/router'
import { For, Show } from 'solid-js'
import { formatPrice, PRODUCTS } from '../../../../shared/data'
import Counter from '../components/Counter'

// The products come from the server, as a SolidStart page loads its data: they are rendered there and sent along for hydration.
const getProducts = query(async () => {
  'use server'

  return PRODUCTS
}, 'products')

export default function Products() {
  const products = createAsync(() => getProducts(), { deferStream: true })

  return (
    <Show when={products()}>
      {list => (
        <>
          <h1>Products</h1>
          <p class="summary">
            {list().length}
            {' '}
            products
          </p>
          <Counter start={0} />
          <ul class="products">
            <For each={list()}>
              {product => (
                <li class="product">
                  <h2>{product.name}</h2>
                  <p class="price">{formatPrice(product.price)}</p>
                  <p class={`stock ${product.stock === 0 ? 'out' : 'in'}`}>
                    {product.stock}
                    {' '}
                    in stock
                  </p>
                  <ul class="tags">
                    <For each={product.tags}>{tag => <li>{tag}</li>}</For>
                  </ul>
                </li>
              )}
            </For>
          </ul>
        </>
      )}
    </Show>
  )
}
