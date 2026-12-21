import { randomBytes } from "node:crypto";

import { sha256Hex } from "./security.js";

export interface GeneratedPat {
  /** Shown to the user once; never stored. */
  token: string;
  /** sha256 hex of the token: the value stored and looked up. */
  hash: string;
  /** Leading characters kept for display, e.g. "plmcp_1a2b3c". */
  prefix: string;
}

/**
 * Personal access token: `prefix` + 32 random bytes as hex. The stored hash
 * is plain sha256 hex, the schema shared by plaid/linkedin/drive/gateway.
 */
export function generatePat(prefix: string, displayLength = 12): GeneratedPat {
  const token = `${prefix}${randomBytes(32).toString("hex")}`;
  return {
    token,
    hash: sha256Hex(token),
    prefix: token.slice(0, displayLength),
  };
}

/** sha256 hex of a raw token (alias of sha256Hex, for readability). */
export const hashPat = sha256Hex;

/**
 * Pulls a PAT with the given prefix out of an Authorization header
 * ("Bearer <prefix>..."), or null.
 */
export function bearerPat(
  authorizationHeader: string | null | undefined,
  prefix: string,
): string | null {
  const header = authorizationHeader ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  return token.startsWith(prefix) && token.length > prefix.length
    ? token
    : null;
}
