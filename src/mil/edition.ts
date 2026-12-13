/**
 * MIL edition switch. Unset, or any value other than `mil`, is the commercial product.
 * Spaces around the value still count, the same way HRVST_BILLING=off does.
 */
export function milEdition(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.HRVST_EDITION ?? "").trim().toLowerCase() === "mil";
}
