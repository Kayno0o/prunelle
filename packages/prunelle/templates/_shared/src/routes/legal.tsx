import { Head } from 'prunelle'

// French law (LCEN art. 1-1) asks every site for these details; `prunelle check` warns until every placeholder below is replaced.
// A private individual publishing without a business may give only the host's details, the host keeping their identity.
export default function LegalNotice() {
  return (
    <section>
      <Head>
        <title>Legal Notice</title>
      </Head>
      <h1>Legal Notice</h1>
      <h2>Publisher</h2>
      <p>__APP_NAME__ is published by [to fill in: your full name, or your company's name, legal form and share capital].</p>
      <p>Address: [to fill in: your home address, or your company's registered office]</p>
      <p>Phone: [to fill in] / Email: [to fill in]</p>
      <p>Registration: [to fill in: RCS or RNE number and VAT number, or remove this line if you have none]</p>
      <p>Publication director: [to fill in: full name]</p>
      <h2>Host</h2>
      <p>[to fill in: the host's name, address and phone number]</p>
    </section>
  )
}
