// Minimal FHIR R4 / SMART App Launch shapes used by the smart-fhir module.
// Deliberately loose: servers vary, and we only read what we format.

export interface FhirResource {
  resourceType: string;
  id?: string;
  meta?: { lastUpdated?: string; versionId?: string };
  [key: string]: unknown;
}

export interface Coding {
  system?: string;
  code?: string;
  display?: string;
}

export interface CodeableConcept {
  coding?: Coding[];
  text?: string;
}

export interface Reference {
  reference?: string;
  display?: string;
}

export interface Quantity {
  value?: number;
  unit?: string;
  code?: string;
  comparator?: string;
}

export interface Bundle extends FhirResource {
  resourceType: "Bundle";
  total?: number;
  link?: { relation: string; url: string }[];
  entry?: {
    fullUrl?: string;
    resource?: FhirResource;
    search?: { mode?: string };
  }[];
}

/** `.well-known/smart-configuration` (SMART App Launch 2.x). */
export interface SmartConfiguration {
  issuer?: string;
  jwks_uri?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  token_endpoint_auth_methods_supported?: string[];
  token_endpoint_auth_signing_alg_values_supported?: string[];
  revocation_endpoint?: string;
  introspection_endpoint?: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  response_types_supported?: string[];
  capabilities?: string[];
  code_challenge_methods_supported?: string[];
  grant_types_supported?: string[];
  [key: string]: unknown;
}

/** Normalized token response. Secrets live only in memory and the sealed store. */
export interface SmartTokenSet {
  accessToken: string;
  tokenType: string;
  /** Epoch ms. */
  expiresAt: number | null;
  refreshToken: string | null;
  /**
   * Epoch ms when the refresh token itself stops working, when the server
   * says (Epic and some others send `refresh_token_expires_in`). Null =
   * unknown/indefinite.
   */
  refreshExpiresAt: number | null;
  scope: string;
  patient: string | null;
  encounter: string | null;
  idToken: string | null;
  /** fhirUser claim from the id_token, when present. */
  fhirUser: string | null;
  /** When this set was issued (epoch ms). */
  issuedAt: number;
}
