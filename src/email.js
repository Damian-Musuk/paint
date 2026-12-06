// Sends the profile number and login links. Uses Resend's HTTP API when RESEND_API_KEY is
// set; otherwise logs the email (local development and tests), so nothing is lost silently.

export async function sendEmail(env, { to, subject, text }) {
  if (env.__outbox) env.__outbox.push({ to, subject, text }); // tests read sent emails here
  if (!env.RESEND_API_KEY) {
    console.log(`[email not sent: no RESEND_API_KEY] to=${to} subject=${subject}\n${text}`);
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text }),
  });
  if (!res.ok) throw new Error(`Email failed: ${res.status} ${await res.text()}`);
}

export function numberEmail(env, name, number) {
  return {
    subject: `Your AR Paint by Numbers number: ${number}`,
    text: `Hi ${name},

Your profile number is ${number}.

Enter it in the Quest at ${env.SITE_URL} to load your pictures. Keep it to yourself: anyone with it can see and paint your pictures, though only you can change settings, delete or share.

Forgotten it? Enter your email on the website and we'll send it again.`,
  };
}

export function loginEmail(env, name, link) {
  return {
    subject: 'Your AR Paint by Numbers login link',
    text: `Hi ${name},

Open this link to log in on the device you asked from. It works once, within 20 minutes:

${link}

If you didn't ask for this, you can ignore this email.`,
  };
}
