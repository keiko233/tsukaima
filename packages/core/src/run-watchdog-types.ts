/**
 * Passive, non-verbal transport progress signal emitted while a turn is working before its
 * first visible output. The harness never fabricates chat text on the agent's behalf.
 */
export type RunProgress = { readonly kind: "typing" };
