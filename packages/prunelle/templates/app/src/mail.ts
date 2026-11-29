import { createMailer } from '@prunellejs/mail'

// Set MAIL_URL and MAIL_FROM in production (see .env.example). In dev, mail lands in the outbox at /_pru/mail.
export const mail = createMailer()
