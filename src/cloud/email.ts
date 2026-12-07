import { htmlEscape, HttpError } from "./http";

export interface TransactionalEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type EmailDelivery = (message: TransactionalEmail) => Promise<void>;

export function cloudflareEmailDelivery(env: Env): EmailDelivery {
  return async (message) => {
    if (String(env.EMAIL_ENABLED) !== "true") {
      throw new HttpError(503, "Email delivery is not configured");
    }
    await env.EMAIL.send({
      to: message.to,
      from: { email: String(env.EMAIL_FROM), name: "Meina" },
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
  };
}

export function claimEmail(to: string, verificationUrl: string): TransactionalEmail {
  return {
    to,
    subject: "Verify your Meina workspace",
    text: `Verify your email and claim your Meina workspace:\n\n${verificationUrl}\n\nThis link expires in 30 minutes and can be used once.\n\n— Meina (Managed Execution, Issues & Next Actions)`,
    html: `<p>Verify your email and claim your Meina workspace.</p><p><a href="${htmlEscape(verificationUrl)}">Verify and open Meina</a></p><p>This link expires in 30 minutes and can be used once.</p><p>— Meina (Managed Execution, Issues &amp; Next Actions)</p>`,
  };
}

export function loginEmail(to: string, loginUrl: string): TransactionalEmail {
  return {
    to,
    subject: "Your Meina sign-in link",
    text: `Open your private Meina workspace:\n\n${loginUrl}\n\nThis link expires in 20 minutes and can be used once.\n\n— Meina (Managed Execution, Issues & Next Actions)`,
    html: `<p>Open your private Meina workspace.</p><p><a href="${htmlEscape(loginUrl)}">Sign in to Meina</a></p><p>This link expires in 20 minutes and can be used once.</p><p>— Meina (Managed Execution, Issues &amp; Next Actions)</p>`,
  };
}
