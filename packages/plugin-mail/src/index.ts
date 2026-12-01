// @prunellejs/mail — Zero-dependency email delivery (JSX/TSX templates, SMTP/SMTPS, Resend, Postmark, MAIL_URL, @prunellejs/jobs retries) + `/_pru/mail` dev outbox & template previews.
// Built strictly on the public PrunellePlugin API (`server(api).route`, `api.inject(JOBS_SERVICE)`).

import type { JobsQueueOptions, JobsService } from 'prunelle/config'
import type { PrunelleChild } from 'prunelle/jsx-runtime'
import type { MailBody, Mailer, MailerOptions, MailMessage, MailPreviewEntry, MailPreviewRegisterOptions, MailTransport, SentMail } from './types'
import { definePlugin, JOBS_SERVICE } from 'prunelle/config'
import { devFromEnv } from 'prunelle/internal/server'
import { nodeEnv } from 'prunelle/server'
import { setAppLang } from './components'
import { renderOutboxHtml, renderPreviewEntries } from './preview'
import { renderMail } from './render'
import { resend, transportFromUrl } from './transports'
import { assertNoHeaderInjection, formatAddress, MailDeliveryUnknownError, MailNotConfiguredError, normalizeList } from './types'

export { Button, Divider, Email, Footer, Heading, Link, Section, Text } from './components'
export type { ButtonProps, DividerProps, EmailProps, FooterProps, HeadingProps, LinkProps, SectionProps, TextAlign, TextProps } from './components'
export { htmlToText, renderMail } from './render'
export { buildMimeMessage, dotStuffSmtpData, smtp } from './smtp'
export type { SmtpOptions } from './smtp'
export { postmark, resend, transportFromUrl } from './transports'
export type { PostmarkOptions, ResendOptions } from './transports'
export { MailDeliveryUnknownError, MailNotConfiguredError } from './types'
export type { MailAddress, MailBody, Mailer, MailerOptions, MailMessage, MailPreviewEntry, MailPreviewOptions, MailPreviewRegisterOptions, MailRetryOptions, MailTransport, RenderedMail, RenderedMailPreview, SentMail } from './types'

const DEFAULT_QUEUE_NAME = 'mail.deliver'
const DEFAULT_RETRY_OPTIONS: JobsQueueOptions = { attempts: 3, backoff: 'exponential' }

function hostOf(site: string | undefined): string | undefined {
  return site !== undefined && URL.canParse(site) ? new URL(site).hostname : undefined
}

function isDevOrTest(devFlag: boolean): boolean {
  const env = nodeEnv()
  if (env === 'production')
    return false
  return devFlag || env === 'test'
}

function toPreviewEntry(
  nameOrEntry: string | MailPreviewEntry,
  renderOrComponent?: ((props?: Record<string, unknown>) => MailBody) | (() => MailBody),
  samplePropsOrOptions?: Record<string, unknown> | MailPreviewRegisterOptions,
  options?: MailPreviewRegisterOptions,
): MailPreviewEntry {
  if (typeof nameOrEntry !== 'string')
    return nameOrEntry
  if (typeof renderOrComponent !== 'function')
    throw new TypeError('@prunellejs/mail: preview() requires a render function or component')

  // Distinguish `preview(name, () => <T />, { subject })` from `preview(name, Comp, { ...sampleProps }, { subject })`.
  const hasExplicitProps = options !== undefined || (samplePropsOrOptions !== undefined && renderOrComponent.length > 0)
  if (hasExplicitProps) {
    const props = samplePropsOrOptions as Record<string, unknown>
    return {
      name: nameOrEntry,
      subject: options?.subject,
      props,
      render: () => (renderOrComponent as (p: Record<string, unknown>) => PrunelleChild | Promise<PrunelleChild>)(props),
    }
  }
  const opts = samplePropsOrOptions as MailPreviewRegisterOptions | undefined
  return {
    name: nameOrEntry,
    subject: opts?.subject,
    render: renderOrComponent as () => MailBody,
  }
}

function createTransportResolver(explicitTransport: MailTransport | undefined): () => MailTransport | undefined {
  let cachedMailUrl: string | undefined
  let cachedUrlTransport: MailTransport | undefined
  return () => {
    if (explicitTransport !== undefined)
      return explicitTransport
    const envUrl = process.env.MAIL_URL
    if (envUrl) {
      if (envUrl !== cachedMailUrl) {
        cachedUrlTransport = transportFromUrl(envUrl)
        cachedMailUrl = envUrl
      }
      return cachedUrlTransport
    }
    if (process.env.RESEND_API_KEY)
      return resend({ apiKey: process.env.RESEND_API_KEY })
    return undefined
  }
}

async function deliverRecord(params: {
  record: SentMail
  transport: MailTransport | undefined
  devOrTest: boolean
  optional: boolean
  asyncQueue: boolean
  queueName: string
  jobs: JobsService | undefined
}): Promise<void> {
  const { record, transport, devOrTest, optional, asyncQueue, queueName, jobs } = params
  if (transport === undefined) {
    if (!devOrTest && !optional)
      throw new MailNotConfiguredError()
    return
  }

  if (jobs !== undefined && asyncQueue) {
    await jobs.enqueue(queueName, record, { key: record.id })
    return
  }

  try {
    await transport.send(record)
  }
  catch (error) {
    if (jobs !== undefined && !(error instanceof MailDeliveryUnknownError)) {
      await jobs.enqueue(queueName, record, { key: record.id })
      return
    }
    throw error
  }
}

export function createMailer(options: MailerOptions = {}): Mailer {
  const outbox: SentMail[] = []
  const previews: MailPreviewEntry[] = [...(options.previews ?? [])]
  const route = options.previewRoute ?? '/_pru/mail'
  const queueName = options.retries?.queue ?? DEFAULT_QUEUE_NAME
  const queueOpts: JobsQueueOptions = {
    attempts: options.retries?.attempts ?? DEFAULT_RETRY_OPTIONS.attempts,
    backoff: options.retries?.backoff ?? DEFAULT_RETRY_OPTIONS.backoff,
  }

  let serverDev: boolean | undefined
  let siteHost: string | undefined
  let injectJobs: (() => JobsService | undefined) | undefined
  const registeredJobs = new WeakSet<JobsService>()
  const getTransport = createTransportResolver(options.transport)

  const ensureJobsQueue = (): JobsService | undefined => {
    const svc = injectJobs?.()
    if (svc === undefined)
      return undefined
    if (!registeredJobs.has(svc)) {
      registeredJobs.add(svc)
      svc.queue<SentMail>(queueName, async (record) => {
        const transport = getTransport()
        if (transport === undefined)
          throw new MailNotConfiguredError()
        try {
          await transport.send(record)
        }
        catch (error) {
          if (error instanceof MailDeliveryUnknownError)
            console.error(`@prunellejs/mail: mail ${record.id} ${JSON.stringify(record.subject)} to ${record.to.join(', ')} is marked failed and will not be retried, as it may already have been sent: ${error.message}`)
          throw error
        }
      }, queueOpts)
    }
    return svc
  }

  const plugin = definePlugin({
    name: '@prunellejs/mail',
    after: ['@prunellejs/jobs'],
    server(api) {
      serverDev = api.dev
      siteHost = hostOf(api.site)
      setAppLang(typeof api.config?.lang === 'string' ? api.config.lang : undefined)
      injectJobs = () => api.inject(JOBS_SERVICE)
      ensureJobsQueue()

      api.onShutdown(() => {
        injectJobs = undefined
        setAppLang(undefined)
      })

      const enablePreview = options.preview !== false && isDevOrTest(api.dev)
      if (!enablePreview)
        return

      api.route('GET', `${route}.json`, async (ctx) => {
        const renderedPreviews = await renderPreviewEntries(previews)
        return ctx.json({ count: outbox.length, messages: outbox, previews: renderedPreviews })
      })

      api.route('GET', route, async () => {
        const renderedPreviews = await renderPreviewEntries(previews)
        const html = renderOutboxHtml(outbox, renderedPreviews)
        // prunelle adds the app's CSP with this page's <style> hash.
        return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      })
    },
  })

  const instance: Mailer = {
    ...plugin,
    outbox,
    isConfigured() {
      return getTransport() !== undefined
    },
    requires() {
      const unmet: string[] = []
      if (getTransport() === undefined && !options.optional)
        unmet.push('no transport, so every send() throws: set `MAIL_URL` or `RESEND_API_KEY`, or pass `transport` to `createMailer()` (`optional: true` drops mail instead).')
      if ((options.from ?? process.env.MAIL_FROM) === undefined)
        unmet.push('no sender, so mail goes out from noreply@<your site host> (noreply@localhost with no `site`): set `MAIL_FROM`, or pass `from` to `createMailer()`.')
      return unmet
    },
    clearOutbox() {
      outbox.length = 0
    },
    preview(
      nameOrEntry: string | MailPreviewEntry,
      renderOrComponent?: ((props?: Record<string, unknown>) => MailBody) | (() => MailBody),
      samplePropsOrOptions?: Record<string, unknown> | MailPreviewRegisterOptions,
      previewOptions?: MailPreviewRegisterOptions,
    ) {
      const entry = toPreviewEntry(nameOrEntry, renderOrComponent, samplePropsOrOptions, previewOptions)
      const existingIndex = previews.findIndex(p => p.name === entry.name)
      if (existingIndex >= 0)
        previews[existingIndex] = entry
      else
        previews.push(entry)
    },
    async send(message: MailMessage) {
      assertNoHeaderInjection(message.subject, 'subject')
      const from = message.from ?? options.from ?? process.env.MAIL_FROM ?? `noreply@${siteHost ?? 'localhost'}`
      const toList = normalizeList(message.to ?? options.to ?? process.env.MAIL_TO, 'to')
      if (toList.length === 0)
        throw new Error(`@prunellejs/mail: send({ subject: ${JSON.stringify(message.subject)} }) has no recipient: give it \`to\`, pass \`to\` to \`createMailer()\`, or set \`MAIL_TO\`.`)

      let html = message.html
      let text = message.text
      if (message.body !== undefined) {
        const rendered = await renderMail(message.body)
        html = html ?? rendered.html
        text = text ?? rendered.text
      }

      const record: SentMail = {
        id: crypto.randomUUID(),
        from: formatAddress(from, 'from'),
        to: toList,
        ...(message.replyTo !== undefined ? { replyTo: formatAddress(message.replyTo, 'replyTo') } : {}),
        subject: message.subject,
        ...(text !== undefined ? { text } : {}),
        ...(html !== undefined ? { html } : {}),
        sentAt: new Date().toISOString(),
      }

      const devOrTest = isDevOrTest(serverDev ?? devFromEnv())
      await deliverRecord({
        record,
        transport: getTransport(),
        devOrTest,
        optional: options.optional === true,
        asyncQueue: options.asyncQueue === true,
        queueName,
        jobs: ensureJobsQueue(),
      })

      // Non-dev/test runs keep no copy: the outbox holds sign-in links in plain text, and no preview reads it there.
      if (devOrTest) {
        outbox.unshift(record)
        if (outbox.length > 100)
          outbox.length = 100
      }
      return record
    },
  }
  return instance
}
