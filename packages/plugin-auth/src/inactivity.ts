// Accounts nobody signs in to are deleted after `inactivity.days`, their owner mailed `warnDays` before: the CNIL deems two years without activity, with a warning, proportionate.

import type { ServerPluginAPI } from 'prunelle/config'
import type { AccountService } from './account'
import type { AuthMailPayload } from './index'
import type { AuthStore, AuthUser } from './store'
import { JOBS_SERVICE } from 'prunelle/config'
import { escapeHtml } from './http'

export interface InactivityOptions {
  /** Days without a sign-in after which an account is deleted (default: 730, the two years the CNIL deems proportionate). */
  days?: number | undefined
  /** Days before the deletion its owner is mailed a link to sign in, which keeps the account (default: 30). */
  warnDays?: number | undefined
}

export interface InactivityPeriod { days: number, warnDays: number }

const DAY_MS = 86_400_000

export function inactivityPeriod(option: boolean | InactivityOptions | undefined): InactivityPeriod | undefined {
  if (option === undefined || option === false)
    return undefined
  const { days = 730, warnDays = 30 } = option === true ? {} : option
  if (!(warnDays > 0 && days > warnDays))
    throw new Error(`prunelle: createAuth({ inactivity }) needs \`days\` above \`warnDays\`, and \`warnDays\` above 0: got days ${days}, warnDays ${warnDays}.`)
  return { days, warnDays }
}

/** What `requires` refuses at start: a purge that could not warn anyone, so would never delete. */
export function inactivityProblems(period: InactivityPeriod | undefined, store: AuthStore<AuthUser> | undefined, sendsMail: boolean, site: string | undefined): string[] {
  if (period === undefined)
    return []
  const problems: string[] = []
  if (store !== undefined && (store.listInactiveUsers === undefined || store.markInactivityWarned === undefined))
    problems.push('`inactivity` needs the store to list idle accounts, and this AuthStore has no `listInactiveUsers` and `markInactivityWarned`: implement them as memoryAuthStore and sqliteAuthStore do.')
  if (!sendsMail)
    problems.push('`inactivity` deletes an account only after mailing its owner, and no mailer is set, so none is ever deleted: pass `mailer` (`createMailer()` from `@prunellejs/mail`) or `sendMail`.')
  else if (site === undefined)
    problems.push('`inactivity` mails each owner a link to sign in, which needs the site\'s address: set `site` in prunelle.config.ts.')
  return problems
}

export function warnIfAccountsKeptForever(option: boolean | InactivityOptions | undefined, warn: (message: string) => void): void {
  if (option === undefined)
    warn('[auth/no-inactivity] accounts are kept until their owner deletes them, even when nobody signs in for years, which the CNIL does not deem proportionate: pass `inactivity: true` to `createAuth()` to delete an account after 2 years without a sign-in, its owner warned by mail 30 days before, or `inactivity: false` to keep accounts on purpose.')
}



interface PurgeDeps<TUser extends AuthUser> {
  store: AuthStore<TUser>
  account: AccountService<TUser>
  period: InactivityPeriod | undefined
  deliverMail: ((mail: AuthMailPayload) => void | Promise<void>) | undefined
  /** Where the warning sends its reader to sign in, once the site is known. */
  signInUrl: () => string | undefined
}

export interface InactivityPurge {
  run: () => Promise<{ warned: number, deleted: number }>
  /** Runs the purge daily, on `@prunellejs/jobs` when the app has it, else in this process; returns its stop. */
  start: (api: ServerPluginAPI) => (() => void) | undefined
}

function warningMail(to: string, url: string, { days, warnDays }: InactivityPeriod): AuthMailPayload {
  const idle = days - warnDays
  return {
    to,
    subject: `Your account will be deleted in ${warnDays} days`,
    text: `Nobody has signed in to your account for ${idle} days, so it will be deleted with its data in ${warnDays} days. To keep it, sign in before then: ${url}`,
    html: `<p>Nobody has signed in to your account for ${idle} days, so it will be deleted with its data in ${warnDays} days.</p><p>To keep it, <a href="${escapeHtml(url)}">sign in</a> before then.</p>`,
    url,
    kind: 'inactive-account',
  }
}

export function createInactivityPurge<TUser extends AuthUser>(deps: PurgeDeps<TUser>): InactivityPurge {
  const { store, account, period, deliverMail } = deps

  async function run(): Promise<{ warned: number, deleted: number }> {
    const done = { warned: 0, deleted: 0 }
    const url = deps.signInUrl()
    if (period === undefined || deliverMail === undefined || url === undefined || store.listInactiveUsers === undefined || store.markInactivityWarned === undefined)
      return done
    const now = Date.now()
    for (const user of await store.listInactiveUsers(now - (period.days - period.warnDays) * DAY_MS)) {
      try {
        if (user.warnedAt === undefined) {
          await deliverMail(warningMail(user.email, url, period))
          await store.markInactivityWarned(user.id, now)
          done.warned++
        }
        else if (user.warnedAt <= now - period.warnDays * DAY_MS && user.activeAt <= now - period.days * DAY_MS) {
          await account.deleteUser(user.id)
          done.deleted++
        }
      }
      catch (error) {
        // A mail that failed is sent again at the next run; an account its deletion refused (the last owner of a shared organization, an app hook) stays.
        console.error(`prunelle: @prunellejs/auth could not ${user.warnedAt === undefined ? 'warn' : 'delete'} the inactive account ${user.id}; it tries again tomorrow.`, error)
      }
    }
    return done
  }

  return {
    run,
    start(api) {
      if (period === undefined)
        return undefined
      const jobs = api.inject(JOBS_SERVICE)
      if (jobs?.schedule !== undefined) {
        jobs.schedule('prunelle-auth-inactivity', '0 4 * * *', async () => {
          await run()
        })
        return undefined
      }
      // Without @prunellejs/jobs each process purges on its own: at start, then every day.
      const runLogged = (): void => void run().catch((error: unknown) => console.error('prunelle: @prunellejs/auth could not list the inactive accounts; it tries again tomorrow.', error))
      runLogged()
      const timer = setInterval(runLogged, DAY_MS)
      timer.unref()
      return () => clearInterval(timer)
    },
  }
}
