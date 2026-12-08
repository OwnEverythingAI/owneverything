import { z } from "zod";

/** A browser navigation address, never an authorization grant. */
export const RecordReference = z.strictObject({
  module: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  type: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  id: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^\s\u0000-\u001f\u007f]+$/),
});
export type RecordReference = z.infer<typeof RecordReference>;
