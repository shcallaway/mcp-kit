// SMART on FHIR (patient standalone launch) client kit. Import from
// "@shcallaway/mcp-kit/smart-fhir". Opt-in: the root entry never loads it.
// Postgres helpers need the optional `pg` peer dependency at runtime.
export { discoverSmartConfiguration, hasCapabilities } from "./discovery.js";
export {
  attachmentToText,
  extractDocumentText,
  markupToText,
  rtfToText,
} from "./documents.js";
export { FhirClient, type FhirClientOptions } from "./fhir.js";
export {
  codeLabel,
  codeText,
  codingFor,
  fhirDate,
  formatAllergy,
  formatCondition,
  formatConditions,
  formatImmunization,
  formatImmunizations,
  formatLab,
  formatLabs,
  formatMedicationGroup,
  formatMedications,
  formatPatient,
  formatQuantity,
  formatResource,
  groupMedications,
  labFlag,
  type MedicationGroup,
  observationValue,
  ref,
  referenceRangeText,
  resourceDate,
  SYSTEMS,
} from "./format.js";
export { type FetchLike, SmartHttpError } from "./http.js";
export {
  type ClientKey,
  chooseAlg,
  createClientAssertion,
  generateClientKey,
  type JwsAlg,
  jwksResponse,
  jwkThumbprint,
  loadClientKeysFromEnv,
  parseClientKey,
  publicJwks,
  signJwt,
} from "./keys.js";
export {
  type AuthorizeUrlOptions,
  assertReadOnlyScopes,
  buildAuthorizeUrl,
  createPkce,
  createState,
  PATIENT_READ_SCOPES,
  type Pkce,
} from "./launch.js";
export { defaultLogger, type SafeLogValue, type SmartLogger } from "./log.js";
export {
  type CachedResource,
  createResourceCache,
  type ResourceCache,
} from "./resource-cache.js";
export {
  createPendingAuthStore,
  createSyncRequests,
  listenForPendingAuth,
  listenForSyncRequests,
  listenOnChannel,
  migrateSmartFhir,
  PENDING_AUTH_CHANNEL,
  type PendingAuth,
  type Sealer,
  type SmartTableNames,
  SYNC_REQUEST_CHANNEL,
  smartFhirSchemaSql,
  smartTableNames,
} from "./store.js";
export {
  type SyncResult,
  type SyncSearch,
  syncPatientCompartment,
  USCDI_SEARCHES,
} from "./sync.js";
export {
  accessTokenExpired,
  type ClientAuthMethod,
  chooseAuthMethod,
  exchangeCode,
  needsReconnect,
  normalizeTokenResponse,
  refreshTokens,
  type SmartClient,
} from "./token.js";
export {
  type ConnectionInfo,
  type ConnectionStatus,
  createTokenStore,
  type TokenStore,
  tokenAad,
} from "./token-store.js";
export {
  assertReadOnlyCatalog,
  attentionReason,
  connectionAlerts,
  HEALTH_RECORD_OPERATIONS,
  type HealthRecordOperation,
  type HealthRecordToolContext,
  runHealthRecordOperation,
  validateHealthRecordArgs,
} from "./tools.js";
export type {
  Bundle,
  CodeableConcept,
  Coding,
  FhirResource,
  Quantity,
  Reference,
  SmartConfiguration,
  SmartTokenSet,
} from "./types.js";
