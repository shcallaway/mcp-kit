import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  sign,
  type webcrypto,
} from "node:crypto";

import { z } from "zod";

import { hasText } from "../text.js";
import { base64url } from "./launch.js";
import type { SmartConfiguration } from "./types.js";

type JsonWebKey = webcrypto.JsonWebKey;

const jwkString = z.string().exactOptional();
const jwkSchema = z.looseObject({
  kid: jwkString,
  kty: jwkString,
  crv: jwkString,
  d: jwkString,
  dp: jwkString,
  dq: jwkString,
  e: jwkString,
  n: jwkString,
  p: jwkString,
  q: jwkString,
  qi: jwkString,
  x: jwkString,
  y: jwkString,
});

export type JwsAlg = "RS384" | "RS256" | "ES384" | "ES256";

/** A client signing key: the private half never leaves the worker. */
export interface ClientKey {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** Algorithms this key can sign with, most preferred first. */
  algs: JwsAlg[];
}

/** RFC 7638 JWK thumbprint (sha256, base64url). */
export function jwkThumbprint(jwk: JsonWebKey): string {
  const members =
    jwk.kty === "EC"
      ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }
      : { e: jwk.e, kty: jwk.kty, n: jwk.n };
  return base64url(
    createHash("sha256").update(JSON.stringify(members)).digest(),
  );
}

function algsFor(publicKey: KeyObject): JwsAlg[] {
  const type = publicKey.asymmetricKeyType;
  if (type === "rsa") return ["RS384", "RS256"];
  if (type === "ec") {
    const crv = publicKey.export({ format: "jwk" }).crv;
    if (crv === "P-384") return ["ES384"];
    if (crv === "P-256") return ["ES256"];
  }
  throw new Error(`Unsupported client key type: ${type ?? "unknown"}`);
}

/**
 * Parses a private key given as PEM, base64-encoded PEM (env-friendly) or a
 * private JWK JSON string. `kid` defaults to the JWK's kid, else its RFC 7638
 * thumbprint (stable across restarts, so JWKS caches stay valid).
 */
export function parseClientKey(material: string, kid?: string): ClientKey {
  const raw = material.trim();
  let privateKey: KeyObject;
  let jwkKid: string | undefined;
  if (raw.startsWith("{")) {
    const parsed = jwkSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error("Invalid private JWK");
    const jwk = parsed.data;
    jwkKid = jwk.kid;
    privateKey = createPrivateKey({ key: jwk, format: "jwk" });
  } else {
    const pem = raw.includes("-----BEGIN")
      ? raw.replace(/\\n/g, "\n")
      : Buffer.from(raw, "base64").toString("utf8");
    privateKey = createPrivateKey(pem);
  }
  if (privateKey.type !== "private") throw new Error("Not a private key");
  const publicKey = createPublicKey(privateKey);
  const algs = algsFor(publicKey);
  if (
    publicKey.asymmetricKeyType === "rsa" &&
    (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
  ) {
    throw new Error("RSA client keys must be at least 2048 bits");
  }
  return {
    kid: kid ?? jwkKid ?? jwkThumbprint(publicKey.export({ format: "jwk" })),
    privateKey,
    publicKey,
    algs,
  };
}

/**
 * Loads client keys from env. `${name}` holds the current signing key;
 * `${name}_PREVIOUS` (optional) keeps a retired key's public half in the JWKS
 * during rotation. `${name}_KID` overrides the kid.
 */
export function loadClientKeysFromEnv(
  env: Record<string, string | undefined> = process.env,
  name = "SMART_CLIENT_PRIVATE_KEY",
): { current: ClientKey; all: ClientKey[] } {
  const material = env[name];
  if (!hasText(material)) throw new Error(`${name} is not set`);
  const kidOverride = env[`${name}_KID`];
  const current = parseClientKey(
    material,
    kidOverride === "" ? undefined : kidOverride,
  );
  const all = [current];
  const previous = env[`${name}_PREVIOUS`];
  if (hasText(previous)) all.push(parseClientKey(previous));
  return { current, all };
}

/** Generates a new RSA-3072 client key (for setup scripts). */
export function generateClientKey(): {
  privateKeyPem: string;
  privateKeyBase64: string;
  key: ClientKey;
} {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" });
  return {
    privateKeyPem,
    privateKeyBase64: Buffer.from(privateKeyPem).toString("base64"),
    key: parseClientKey(privateKeyPem),
  };
}

/**
 * Public JWKS (`/.well-known/jwks.json`). Only public members are emitted;
 * a private parameter in the output throws instead of leaking.
 */
export function publicJwks(keys: ClientKey[]): { keys: JsonWebKey[] } {
  return {
    keys: keys.map((key) => {
      const jwk = key.publicKey.export({ format: "jwk" });
      for (const priv of ["d", "p", "q", "dp", "dq", "qi", "oth", "k"]) {
        if (priv in jwk) throw new Error("Refusing to publish a private JWK");
      }
      const [alg] = key.algs;
      return {
        ...jwk,
        kid: key.kid,
        use: "sig",
        ...(alg === undefined ? {} : { alg }),
      };
    }),
  };
}

/**
 * A fetch-style JWKS response (Hono/Bun handlers can return it directly;
 * Express can `res.json(publicJwks(keys))`). Cacheable for an hour.
 */
export function jwksResponse(keys: ClientKey[]): Response {
  return new Response(JSON.stringify(publicJwks(keys)), {
    headers: {
      "content-type": "application/json",
      "cache-control": "public, max-age=3600",
    },
  });
}

/** Picks the signing alg: server's advertised list, else RS384/ES384. */
export function chooseAlg(key: ClientKey, config?: SmartConfiguration): JwsAlg {
  const advertised = config?.token_endpoint_auth_signing_alg_values_supported;
  if (advertised && advertised.length > 0) {
    const alg = key.algs.find((a) => advertised.includes(a));
    if (!alg) {
      throw new Error(
        `Client key supports ${key.algs.join("/")} but server wants ${advertised.join("/")}`,
      );
    }
    return alg;
  }
  const [first] = key.algs;
  if (first === undefined)
    throw new Error("Client key has no signing algorithm");
  return first;
}

/** Compact JWS (RSxxx or ESxxx); ECDSA signatures in IEEE P1363 form per RFC 7518. */
export function signJwt(
  payload: Record<string, unknown>,
  key: ClientKey,
  alg: JwsAlg,
): string {
  const header = { alg, kid: key.kid, typ: "JWT" };
  const input = `${base64url(Buffer.from(JSON.stringify(header)))}.${base64url(
    Buffer.from(JSON.stringify(payload)),
  )}`;
  const hash = `sha${alg.slice(2)}`;
  const signature = sign(hash, Buffer.from(input), {
    key: key.privateKey,
    ...(alg.startsWith("ES") ? { dsaEncoding: "ieee-p1363" as const } : {}),
  });
  return `${input}.${base64url(signature)}`;
}

/**
 * SMART `private_key_jwt` client assertion: iss = sub = client_id,
 * aud = token endpoint, 5-minute expiry, unique jti.
 */
export function createClientAssertion(options: {
  clientId: string;
  tokenEndpoint: string;
  key: ClientKey;
  alg: JwsAlg;
  now?: number;
}): string {
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  return signJwt(
    {
      iss: options.clientId,
      sub: options.clientId,
      aud: options.tokenEndpoint,
      jti: randomUUID(),
      iat: now,
      exp: now + 300,
    },
    options.key,
    options.alg,
  );
}
