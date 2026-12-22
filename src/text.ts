/** True for a string that is neither undefined/null nor empty. */
export const hasText = (value: string | null | undefined): value is string =>
  value !== undefined && value !== null && value !== "";
