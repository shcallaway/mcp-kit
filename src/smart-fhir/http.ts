// Shared fetch helpers. Errors never include response bodies or URLs with
// query strings: those can carry PHI or credentials.

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export class SmartHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** OAuth `error` code (token endpoint) when the server sent one. */
    readonly oauthError?: string,
  ) {
    super(message);
    this.name = "SmartHttpError";
  }
}

export function safePath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "<invalid url>";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}
