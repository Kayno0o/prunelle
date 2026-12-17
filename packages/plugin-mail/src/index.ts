// @prunellejs/mail — Zero-dependency email delivery (JSX/TSX templates, SMTP/SMTPS, Resend, Postmark, MAIL_URL, @prunellejs/jobs retries) + `/_pru/mail` dev outbox & template previews.
// Built strictly on the public PrunellePlugin API (`server(api).route`, `api.inject(JOBS_SERVICE)`).

import type { JobsQueueOptions, JobsService } from 'prunelle/config'
import type { PrunelleChild } from 'prunelle/jsx-runtime'
import type { MailAttachment, MailBody, Mailer, MailerOptions, MailMessage, MailPreviewEntry, MailPreviewRegisterOptions, MailTransport, SentMail } from './types'
import { definePlugin, JOBS_SERVICE, serviceKey } from 'prunelle/config'
import { devFromEnv, getAppContext, nodeEnv } from 'prunelle/server'
import { renderOutboxHtml, renderPreviewEntries } from './preview'
import { renderMail } from './render'
import { postmark, resend, transportFromUrl } from './transports'
import { assertNoHeaderInjection, formatAddress, isNonRetryableMailError, MailDeliveryUnknownError, MailNotConfiguredError, normalizeList, validateAttachments, validateHeaders } from './types'

export { Button, Divider, Email, Footer, Heading, Link, Section, Text } from './components'
export type { ButtonProps, DividerProps, EmailProps, FooterProps, HeadingProps, LinkProps, SectionProps, TextAlign, TextProps } from './components'
export { htmlToText, renderMail } from './render'
export type { RenderMailOptions } from './render'
export { buildMimeMessage, dotStuffSmtpData, smtp } from './smtp'
export type { SmtpOptions } from './smtp'
export { postmark, resend, transportFromUrl } from './transports'
export type { PostmarkOptions, ResendOptions } from './transports'
export { MailDeliveryError, MailDeliveryUnknownError, MailNotConfiguredError } from './types'
export type { MailAddress, MailAttachment, MailBody, Mailer, MailerOptions, MailMessage, MailPreviewEntry, MailPreviewOptions, MailPreviewRegisterOptions, MailRetryOptions, MailSendOptions, MailTransport, RenderedMail, RenderedMailPreview, SentMail } from './types'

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

interface TransportResolver {
  get: () => MailTransport | undefined
  close: () => Promise<void>
}

function createTransportResolver(explicitTransport: MailTransport | undefined): TransportResolver {
  let cachedMailUrl: string | undefined
  let cachedUrlTransport: MailTransport | undefined
  return {
    get() {
      if (explicitTransport !== undefined)
        return explicitTransport
      const envUrl = process.env.MAIL_URL
      if (envUrl) {
        if (envUrl !== cachedMailUrl) {
          void cachedUrlTransport?.close?.()
          cachedUrlTransport = transportFromUrl(envUrl)
          cachedMailUrl = envUrl
        }
        return cachedUrlTransport
      }
      if (process.env.RESEND_API_KEY)
        return resend({ apiKey: process.env.RESEND_API_KEY })
      if (process.env.POSTMARK_SERVER_TOKEN)
        return postmark({ serverToken: process.env.POSTMARK_SERVER_TOKEN })
      return undefined
    },
    async close() {
      await explicitTransport?.close?.()
      await cachedUrlTransport?.close?.()
    },
  }
}

interface SerializedAttachment {
  filename: string
  contentType: string
  content: string
  binary?: true | undefined
}

type QueuedMailPayload = Omit<SentMail, 'attachments'> & {
  attachments?: SerializedAttachment[] | undefined
}

// `@prunellejs/jobs` persists payloads via JSON, which would turn `Uint8Array` into `{ "0": ... }`: encode binary attachments to base64 across the queue boundary.
function serializeMailForQueue(record: SentMail): SentMail | QueuedMailPayload {
  if (record.attachments === undefined || !record.attachments.some(a => a.content instanceof Uint8Array))
    return record
  return {
    ...record,
    attachments: record.attachments.map(a => a.content instanceof Uint8Array
      ? { filename: a.filename, contentType: a.contentType, content: Buffer.from(a.content).toString('base64'), binary: true as const }
      : { filename: a.filename, contentType: a.contentType, content: a.content }),
  }
}

function deserializeMailFromQueue(payload: SentMail | QueuedMailPayload): SentMail {
  if (payload.attachments === undefined)
    return payload as SentMail
  const attachments: MailAttachment[] = payload.attachments.map((a) => {
    if ('binary' in a && a.binary === true && typeof a.content === 'string')
      return { filename: a.filename, contentType: a.contentType, content: new Uint8Array(Buffer.from(a.content, 'base64')) }
    return { filename: a.filename, contentType: a.contentType, content: a.content }
  })
  return { ...payload, attachments }
}

function serializeOutboxMessage(record: SentMail): Record<string, unknown> | SentMail {
  if (record.attachments === undefined || !record.attachments.some(a => a.content instanceof Uint8Array))
    return record
  return {
    ...record,
    attachments: record.attachments.map(a => ({
      filename: a.filename,
      contentType: a.contentType,
      content: a.content instanceof Uint8Array ? Buffer.from(a.content).toString('base64') : a.content,
    })),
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
    await jobs.enqueue(queueName, serializeMailForQueue(record), { key: record.id })
    return
  }

  try {
    await transport.send(record, jobs !== undefined ? { retry: false } : undefined)
  }
  catch (error) {
    if (jobs !== undefined && !isNonRetryableMailError(error)) {
      await jobs.enqueue(queueName, serializeMailForQueue(record), { key: record.id })
      return
    }
    throw error
  }
}

async function buildSentRecord(
  message: MailMessage,
  defaults: { from?: MailerOptions['from'], to?: MailerOptions['to'], siteHost?: string | undefined, serverLang?: string | undefined },
): Promise<SentMail> {
  assertNoHeaderInjection(message.subject, 'subject')
  const from = message.from ?? defaults.from ?? process.env.MAIL_FROM ?? `noreply@${defaults.siteHost ?? 'localhost'}`
  const toList = normalizeList(message.to ?? defaults.to ?? process.env.MAIL_TO, 'to')
  if (toList.length === 0)
    throw new Error(`@prunellejs/mail: send({ subject: ${JSON.stringify(message.subject)} }) has no recipient: give it \`to\`, pass \`to\` to \`createMailer()\`, or set \`MAIL_TO\`.`)
  const ccList = normalizeList(message.cc, 'cc')
  const bccList = normalizeList(message.bcc, 'bcc')
  const customHeaders = validateHeaders(message.headers)
  const attachments = validateAttachments(message.attachments)

  let html = message.html
  let text = message.text
  if (message.body !== undefined) {
    const rendered = await renderMail(message.body, defaults.serverLang !== undefined ? { lang: defaults.serverLang } : undefined)
    html = html ?? rendered.html
    text = text ?? rendered.text
  }

  return {
    id: crypto.randomUUID(),
    from: formatAddress(from, 'from'),
    to: toList,
    ...(ccList.length > 0 ? { cc: ccList } : {}),
    ...(bccList.length > 0 ? { bcc: bccList } : {}),
    ...(message.replyTo !== undefined ? { replyTo: formatAddress(message.replyTo, 'replyTo') } : {}),
    subject: message.subject,
    ...(text !== undefined ? { text } : {}),
    ...(html !== undefined ? { html } : {}),
    ...(customHeaders !== undefined ? { headers: customHeaders } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
    sentAt: new Date().toISOString(),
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

  interface MailServerState {
    readonly dev: boolean
    readonly siteHost: string | undefined
    readonly lang: string | undefined
    readonly injectJobs: () => JobsService | undefined
  }

  // Per-mailer service key so concurrent servers sharing one mailer isolate their own flags, host, lang, and jobs.
  const serverStateKey = serviceKey<MailServerState>(`prunelle.mail.server:${crypto.randomUUID()}`)
  const activeServers = new Set<MailServerState>()
  const registeredJobs = new WeakSet<JobsService>()
  const transports = createTransportResolver(options.transport)

  const resolveServerState = (): MailServerState | undefined => {
    const appCtx = getAppContext()
    if (appCtx !== undefined)
      return appCtx.inject(serverStateKey)
    let fallback: MailServerState | undefined
    for (const s of activeServers)
      fallback = s
    return fallback
  }

  const ensureJobsQueue = (svc: JobsService | undefined): JobsService | undefined => {
    if (svc === undefined)
      return undefined
    if (!registeredJobs.has(svc)) {
      registeredJobs.add(svc)
      svc.queue<SentMail | QueuedMailPayload>(queueName, async (payload) => {
        const record = deserializeMailFromQueue(payload)
        const transport = transports.get()
        if (transport === undefined)
          throw new MailNotConfiguredError()
        try {
          await transport.send(record, { retry: false })
        }
        catch (error) {
          if (error instanceof MailDeliveryUnknownError)
            console.error(`@prunellejs/mail: mail ${record.id} is marked failed and will not be retried, as it may already have been sent: ${error.message}`)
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
      const state: MailServerState = {
        dev: api.dev,
        siteHost: hostOf(api.site),
        lang: typeof api.config?.lang === 'string' ? api.config.lang : undefined,
        injectJobs: () => api.inject(JOBS_SERVICE),
      }
      api.provide(serverStateKey, state)
      activeServers.add(state)
      ensureJobsQueue(state.injectJobs())

      api.onShutdown(async () => {
        activeServers.delete(state)
        if (activeServers.size === 0)
          await transports.close()
      })

      const enablePreview = options.preview !== false && isDevOrTest(api.dev)
      if (!enablePreview)
        return

      api.route('GET', `${route}.json`, async (ctx) => {
        const renderedPreviews = await renderPreviewEntries(previews, state.lang)
        return ctx.json({ count: outbox.length, messages: outbox.map(serializeOutboxMessage), previews: renderedPreviews })
      })

      api.route('GET', route, async () => {
        const renderedPreviews = await renderPreviewEntries(previews, state.lang)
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
      return transports.get() !== undefined
    },
    requires() {
      const unmet: string[] = []
      if (transports.get() === undefined && !options.optional)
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
      const state = resolveServerState()
      const record = await buildSentRecord(message, {
        from: options.from,
        to: options.to,
        siteHost: state?.siteHost,
        serverLang: state?.lang,
      })

      const devOrTest = isDevOrTest(state?.dev ?? devFromEnv())
      await deliverRecord({
        record,
        transport: transports.get(),
        devOrTest,
        optional: options.optional === true,
        asyncQueue: options.asyncQueue === true,
        queueName,
        jobs: ensureJobsQueue(state?.injectJobs()),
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
