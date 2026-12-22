// Minimal FHIR R4 / SMART App Launch shapes used by the smart-fhir module.
// Deliberately loose: servers vary, and we only read what we format.

export type {
  Bundle,
  CodeableConcept,
  Coding,
  FhirResource,
  Quantity,
  Reference,
  SmartConfiguration,
} from "./schemas.js";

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
