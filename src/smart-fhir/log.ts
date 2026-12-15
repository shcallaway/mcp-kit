// PHI-free logging. Only resource types, counts, status codes, connection
// ids and durations go through here; never resource bodies, names, codes,
// URLs with query strings, or token material.

export type SafeLogValue = string | number | boolean | null | undefined;

export type SmartLogger = (
  event: string,
  fields?: Record<string, SafeLogValue>,
) => void;

export const defaultLogger: SmartLogger = (event, fields = {}) => {
  console.log(JSON.stringify({ scope: "smart-fhir", event, ...fields }));
};
