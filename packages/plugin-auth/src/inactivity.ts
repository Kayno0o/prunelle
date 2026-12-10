// Accounts nobody signs in to are deleted after `inactivity.days`, their owner mailed `warnDays` before: the CNIL deems two years without activity, with a warning, proportionate.

import type { ServerPluginAPI } from 'prunelle/config'
import type { AccountService } from './account'
import type { AuthMailPayload } from './index'
import type { AuthStore, AuthUser } from './store'
import { scheduleDaily } from 'prunelle/config'
import { escapeHtml } from './http'
import { isKnownAtomicStore } from './store'

export interface InactivityOptions {
  /** Days without a sign-in after which an account is deleted (default: 730, the two years the CNIL deems proportionate). */
  days?: number | undefined
  /** Days before the deletion its owner is mailed a link to sign in, which keeps the account (default: 30). */
  warnDays?: number | undefined
}

export interface InactivityPeriod { days: number, warnDays: number }

const DAY_MS = 86_400_000

// How long a claim of a warning or of a deletion holds before another run takes it over.
// A claim lapses after this, so a run that died is taken over; a process whose clock runs an hour ahead could take a live one, at worst sending a warning twice.
const LEASE_MS = 3_600_000
// The warning stamp of an account says where it stands: absent is not warned, `-t` a warning claimed at t and not yet sent, `t` a warning sent at t, `DELETING + t` a deletion claimed at t.
const DELETING = 2 ** 50

function nextStep(stamp: number | undefined, now: number, warnMs: number): 'warn' | 'delete' | 'wait' {
  if (stamp === undefined)
    return 'warn'
  if (stamp < 0)
    return now + stamp >= LEASE_MS ? 'warn' : 'wait'
  if (stamp >= DELETING)
    return now - (stamp - DELETING) >= LEASE_MS ? 'delete' : 'wait'
  return stamp <= now - warnMs ? 'delete' : 'wait'
}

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
  if (store !== undefined && !isKnownAtomicStore(store) && (store.listInactiveUsers === undefined || store.markInactivityWarned === undefined))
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
  /** Runs the purge daily, on `@prunellejs/jobs` when the app has it, else in this process. */
  start: (api: ServerPluginAPI) => void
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
    const markWarned = store.markInactivityWarned.bind(store)
    // Of several processes running this purge (`prunelle start --workers`), the one whose compare-and-set lands warns or deletes the account, and the others pass it by.
    const claim = async (userId: string, at: number | undefined, expected?: number): Promise<boolean> => await markWarned(userId, at, expected) !== false
    for (const user of await store.listInactiveUsers(now - (period.days - period.warnDays) * DAY_MS)) {
      const stamp = user.warnedAt
      const step = nextStep(stamp, now, period.warnDays * DAY_MS)
      try {
        if (step === 'warn') {
          // A claim the deletion ignores, until the mail is sent: a process that dies in between leaves it to lapse, and the next run warns again.
          if (!await claim(user.id, -now, stamp))
            continue
          try {
            await deliverMail(warningMail(user.email, url, period))
          }
          catch (error) {
            // A warning that was not sent is claimed back, so the next run mails it again.
            try {
              await claim(user.id, stamp, -now)
            }
            catch (backError) {
              console.error(`prunelle: @prunellejs/auth could not release the warning claim of the inactive account ${user.id}; it is mailed again once the claim lapses.`, backError)
            }
            throw error
          }
          done.warned++
          // The mail went out: a stamp that cannot be recorded leaves the claim to lapse and the account to be warned once more, never deleted unwarned.
          await claim(user.id, Date.now(), -now).catch((error: unknown) => {
            console.error(`prunelle: @prunellejs/auth warned the inactive account ${user.id} but could not record it; it is warned again once the claim lapses.`, error)
          })
        }
        else if (step === 'delete' && user.activeAt <= now - period.days * DAY_MS) {
          // A deletion claim the listing still returns but no run takes before it lapses, so two runs never delete one account and one that died mid-way is retried.
          if (!await claim(user.id, DELETING + now, stamp))
            continue
          await account.deleteUser(user.id)
          done.deleted++
        }
      }
      catch (error) {
        // A mail that failed is sent again at the next run; an account its deletion refused (the last owner of a shared organization, an app hook) stays.
        console.error(`prunelle: @prunellejs/auth could not ${step === 'warn' ? 'warn' : 'delete'} the inactive account ${user.id}; it tries again tomorrow.`, error)
      }
    }
    return done
  }

  return {
    run,
    start(api) {
      if (period !== undefined)
        scheduleDaily(api, 'prunelle-auth-inactivity', '0 4 * * *', run, 'prunelle: @prunellejs/auth could not list the inactive accounts; it tries again tomorrow.')
    },
  }
}
