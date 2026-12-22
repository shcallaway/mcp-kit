// Zod schemas for the FHIR / SMART shapes the module reads. Servers vary, so
// every field is optional and unknown keys pass through; a field of the wrong
// type reads as absent instead of leaking an unchecked value downstream.
import { z } from "zod";

export const codingSchema = z.object({
  system: z.string().optional(),
  code: z.string().optional(),
  display: z.string().optional(),
});
export type Coding = z.infer<typeof codingSchema>;

export const codeableConceptSchema = z.object({
  coding: z.array(codingSchema).optional(),
  text: z.string().optional(),
});
export type CodeableConcept = z.infer<typeof codeableConceptSchema>;

export const referenceSchema = z.object({
  reference: z.string().optional(),
  display: z.string().optional(),
});
export type Reference = z.infer<typeof referenceSchema>;

export const quantitySchema = z.object({
  value: z.number().optional(),
  unit: z.string().optional(),
  code: z.string().optional(),
  comparator: z.string().optional(),
});
export type Quantity = z.infer<typeof quantitySchema>;

export const periodSchema = z.object({ start: z.string().optional() });
export const rangeSchema = z.object({
  low: quantitySchema.optional(),
  high: quantitySchema.optional(),
});
export const ratioSchema = z.object({
  numerator: quantitySchema.optional(),
  denominator: quantitySchema.optional(),
});
export const refRangeSchema = z.object({
  low: quantitySchema.optional(),
  high: quantitySchema.optional(),
  text: z.string().optional(),
});

export const fhirResourceSchema = z.looseObject({
  resourceType: z.string(),
  id: z.string().optional(),
  meta: z
    .object({
      lastUpdated: z.string().optional(),
      versionId: z.string().optional(),
    })
    .optional(),
});
export type FhirResource = z.infer<typeof fhirResourceSchema>;

export const bundleSchema = z.looseObject({
  resourceType: z.literal("Bundle"),
  id: z.string().optional(),
  meta: fhirResourceSchema.shape.meta,
  total: z.number().optional(),
  link: z.array(z.object({ relation: z.string(), url: z.string() })).optional(),
  entry: z
    .array(
      z.object({
        fullUrl: z.string().optional(),
        resource: fhirResourceSchema.optional(),
        search: z.object({ mode: z.string().optional() }).optional(),
      }),
    )
    .optional(),
});
export type Bundle = z.infer<typeof bundleSchema>;

/** `.well-known/smart-configuration` (SMART App Launch 2.x). */
export const smartConfigurationSchema = z.looseObject({
  issuer: z.string().optional(),
  jwks_uri: z.string().optional(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  token_endpoint_auth_signing_alg_values_supported: z
    .array(z.string())
    .optional(),
  revocation_endpoint: z.string().optional(),
  introspection_endpoint: z.string().optional(),
  registration_endpoint: z.string().optional(),
  scopes_supported: z.array(z.string()).optional(),
  response_types_supported: z.array(z.string()).optional(),
  capabilities: z.array(z.string()).optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  grant_types_supported: z.array(z.string()).optional(),
});
export type SmartConfiguration = z.infer<typeof smartConfigurationSchema>;

/** One field of a resource, parsed against `schema`; absent or malformed reads as undefined. */
export function field<T>(
  source: Record<string, unknown> | undefined,
  key: string,
  schema: z.ZodType<T>,
): T | undefined {
  if (source === undefined) return undefined;
  const parsed = schema.safeParse(source[key]);
  return parsed.success ? parsed.data : undefined;
}

export const codeableConceptList = z.array(codeableConceptSchema);
