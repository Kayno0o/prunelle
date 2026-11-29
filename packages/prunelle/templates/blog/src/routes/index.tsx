import { Badge, Card, CardBody, CardFooter, CardHeader, Cluster, Stack } from '@prunellejs/ui'
import { Head } from 'prunelle'
import { posts } from '../posts'

export const prerender = true

export default async function BlogIndex() {
  const list = posts.all()
  return (
    <Stack gap="lg">
      <Head>
        <title>Articles</title>
      </Head>
      <h1 class="page-title">Articles</h1>
      {list.map(post => (
        <Card key={post.slug}>
          <CardHeader>
            <h2 class="card-title"><a href={`/blog/${post.slug}`} class="post-link">{post.data.title}</a></h2>
          </CardHeader>
          <CardBody>
            <p class="post-desc">{post.data.description ?? ''}</p>
          </CardBody>
          <CardFooter>
            <Cluster>
              <span>{post.data.date} · {post.readingMinutes} min read</span>
              {(post.data.tags ?? []).map(tag => <Badge key={tag}>{tag}</Badge>)}
            </Cluster>
          </CardFooter>
        </Card>
      ))}
    </Stack>
  )
}
