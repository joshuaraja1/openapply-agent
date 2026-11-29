import { z } from "zod";

/** Every reconciler replacement of paid access advances this row in the same
 * transaction as the entitlement rows. A capture preflight reads it on both
 * sides of its paginated query, then the one-send claim checks its revision. */
export const entitlementStateKey = "ACCESS_STATE";
export const entitlementRevisionSchema = z.uuid().refine(value => value === value.toLowerCase());

export const entitlementStateSchema = z.object({
  pk: z.string().min(1), sk: z.literal(entitlementStateKey),
  revision: entitlementRevisionSchema,
});
