import { z } from "zod";

import { hasText } from "./text.js";

const resendErrorSchema = z.object({ message: z.string() });

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export type EmailResult = { ok: true } | { ok: false; error: string };

export interface EmailSenderOptions {
  /** "console" logs the message (local dev); "resend" sends it. */
  transport: "console" | "resend";
  apiKey?: string;
  from: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

const RESEND_URL = "https://api.resend.com/emails";

async function postResend(
  send: typeof fetch,
  apiKey: string,
  body: Record<string, unknown>,
): Promise<EmailResult> {
  try {
    const response = await send(RESEND_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return { ok: true };
    const detail = resendErrorSchema.safeParse(
      await response.json().catch(() => null),
    );
    return {
      ok: false,
      error: detail.success
        ? detail.data.message
        : `Resend responded ${response.status}`,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.name : "Unable to send email",
    };
  }
}

/**
 * Transactional email over the Resend HTTP API (no SDK dependency), or the
 * console in dev. Never throws; returns { ok: false, error } instead.
 */
export function createEmailSender(
  options: EmailSenderOptions,
): (message: EmailMessage) => Promise<EmailResult> {
  const send = options.fetch ?? fetch;
  const log =
    options.log ??
    ((line: string) => {
      console.log(line);
    });
  return async (message) => {
    if (options.transport === "console") {
      log(
        `\n[email:console] to=${message.to} subject=${message.subject}\n${message.text}\n`,
      );
      return { ok: true };
    }
    if (!hasText(options.apiKey))
      return { ok: false, error: "RESEND_API_KEY not set" };
    return postResend(send, options.apiKey, {
      from: options.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      ...(hasText(message.html) ? { html: message.html } : {}),
    });
  };
}

/** The standard sign-in email: "Sign in to <appName>" with a 15-minute link. */
export function magicLinkEmail(
  appName: string,
  to: string,
  url: string,
): EmailMessage {
  return {
    to,
    subject: `Sign in to ${appName}`,
    text: `Click to sign in to ${appName}:\n\n${url}\n\nThis link expires in 15 minutes. If you didn't request it, ignore this email.`,
  };
}

export interface ResendMagicLinkOptions {
  apiKey: string;
  from: string;
  subject: string;
  text: (url: string) => string;
  fetch?: typeof fetch;
}

/** better-auth magic-link sender backed by the Resend HTTP API. */
export function resendMagicLinkSender(
  options: ResendMagicLinkOptions,
): (message: { email: string; url: string }) => Promise<void> {
  const send = options.fetch ?? fetch;
  return async ({ email, url }) => {
    const result = await postResend(send, options.apiKey, {
      from: options.from,
      to: [email],
      subject: options.subject,
      text: options.text(url),
    });
    if (!result.ok) throw new Error("Unable to send sign-in email");
  };
}
