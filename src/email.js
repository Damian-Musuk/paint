// Sends one-time login codes. Uses Resend's HTTP API when RESEND_API_KEY is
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

export function loginCodeEmail(name, code) {
  return {
    subject: 'Your AR Paint by Numbers sign-in code',
    text: `Hi ${name},

Your one-time sign-in code is ${code}.

Enter it on the AR Paint by Numbers website. It expires in 10 minutes and can only be used once.

If you didn't ask for this code, you can ignore this email.`,
  };
}
