import { CookieTable, Head } from 'prunelle'

// What the RGPD (art. 13) asks to tell people when their data is collected, written for what @prunellejs/auth stores by default; `prunelle check` warns until every placeholder below is replaced.
// Change it when the app collects more, or when you change the auth plugin's storeIp, storeUserAgent or sessionTtlSeconds.
export default function Privacy() {
  return (
    <section>
      <Head>
        <title>Privacy</title>
      </Head>
      <h1>Privacy</h1>
      <h2>Who is responsible</h2>
      <p>__APP_NAME__ is run by [to fill in: your name or your company's, as on the legal notice]. For any question about your data, write to [to fill in: a contact email].</p>
      <h2>What we collect and why</h2>
      <p>To create your account and sign you in: your email address and a hash of your password, never the password itself. This is needed to provide the service you sign up for (RGPD art. 6.1.b).</p>
      <p>To keep the notes you write: their text, for the same reason.</p>
      <p>To keep you signed in and protect your account: a session cookie, which the site cannot work without and which therefore needs no consent, and for each session the name of your browser and a shortened IP address with its last part removed.</p>
      <h2>How long we keep it</h2>
      <p>A session ends 30 days after your last visit, or when you sign out, and is then deleted. An account whose email address is not confirmed within 7 days is deleted. Your account and your notes are kept until you delete the account from your dashboard.</p>
      <h2>Cookies</h2>
      <p>Every cookie this site sets is essential to it, so none waits for your consent:</p>
      <CookieTable />
      <h2>Who receives it</h2>
      <p>Nobody else: the data stays with our host, [to fill in: the host's name], and is not shared or sold.</p>
      <h2>Your rights</h2>
      <p>Once signed in, your <a href="/dashboard">dashboard</a> lets you download everything we keep about you and delete your account. To correct your data or object to its use, write to the address above. If you are not satisfied with our answer, you can complain to the CNIL (cnil.fr).</p>
    </section>
  )
}
