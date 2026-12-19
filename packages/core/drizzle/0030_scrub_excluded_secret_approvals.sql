UPDATE "workspace_approvals"
SET
  "input" = CASE
    WHEN jsonb_typeof("input") = 'object'
      THEN "input" - ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
    ELSE "input"
  END,
  "original_input" = CASE
    WHEN "original_input" IS NOT NULL AND jsonb_typeof("original_input") = 'object'
      THEN "original_input" - ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
    ELSE "original_input"
  END,
  "status" = CASE
    WHEN "status" = 'pending' THEN 'expired'
    ELSE "status"
  END,
  "resolved_by" = CASE
    WHEN "status" = 'pending' THEN 'system:migration'
    ELSE "resolved_by"
  END,
  "resolved_at" = CASE
    WHEN "status" = 'pending' THEN COALESCE("resolved_at", now())
    ELSE "resolved_at"
  END,
  "reason" = CASE
    WHEN "status" = 'pending' THEN 'Excluded from approval governance on upgrade'
    ELSE "reason"
  END,
  "version" = CASE
    WHEN "status" = 'pending' THEN "version" + 1
    ELSE "version"
  END
WHERE "action" IN (
  'workspace.email.connection.connect',
  'workspace.email.connection.setWebhookSecret',
  'workspace.email.connection.provisionWebhook'
)
  AND (
    "status" = 'pending'
    OR (
      jsonb_typeof("input") = 'object'
      AND "input" ?| ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
    )
    OR (
      "original_input" IS NOT NULL
      AND jsonb_typeof("original_input") = 'object'
      AND "original_input" ?| ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
    )
  );
--> statement-breakpoint
UPDATE "action_receipts"
SET "result" = CASE
  WHEN "action" IN (
    'workspace.approval.approve',
    'workspace.approval.reject',
    'workspace.approval.edit'
  ) THEN CASE
    WHEN jsonb_typeof("result" -> 'originalInput') = 'object' THEN jsonb_set(
      CASE
        WHEN jsonb_typeof("result" -> 'input') = 'object' THEN jsonb_set(
          "result",
          '{input}',
          ("result" -> 'input') - ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
        )
        ELSE "result"
      END,
      '{originalInput}',
      ("result" -> 'originalInput') - ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
    )
    WHEN jsonb_typeof("result" -> 'input') = 'object' THEN jsonb_set(
      "result",
      '{input}',
      ("result" -> 'input') - ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
    )
    ELSE "result"
  END
  ELSE jsonb_set(
    "result",
    '{results}',
    (
      SELECT jsonb_agg(
        CASE
          WHEN jsonb_typeof(elem) = 'object'
            AND jsonb_typeof(elem -> 'approval') = 'object'
            AND (elem -> 'approval' ->> 'action') IN (
              'workspace.email.connection.connect',
              'workspace.email.connection.setWebhookSecret',
              'workspace.email.connection.provisionWebhook'
            )
          THEN jsonb_set(
            elem,
            '{approval}',
            CASE
              WHEN jsonb_typeof(elem -> 'approval' -> 'originalInput') = 'object' THEN jsonb_set(
                CASE
                  WHEN jsonb_typeof(elem -> 'approval' -> 'input') = 'object' THEN jsonb_set(
                    elem -> 'approval',
                    '{input}',
                    (elem -> 'approval' -> 'input') - ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
                  )
                  ELSE elem -> 'approval'
                END,
                '{originalInput}',
                (elem -> 'approval' -> 'originalInput') - ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
              )
              WHEN jsonb_typeof(elem -> 'approval' -> 'input') = 'object' THEN jsonb_set(
                elem -> 'approval',
                '{input}',
                (elem -> 'approval' -> 'input') - ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
              )
              ELSE elem -> 'approval'
            END
          )
          ELSE elem
        END
        ORDER BY ord
      )
      FROM jsonb_array_elements("result" -> 'results') WITH ORDINALITY AS t(elem, ord)
    )
  )
END
WHERE (
  "action" IN (
    'workspace.approval.approve',
    'workspace.approval.reject',
    'workspace.approval.edit'
  )
  AND jsonb_typeof("result") = 'object'
  AND ("result" ->> 'action') IN (
    'workspace.email.connection.connect',
    'workspace.email.connection.setWebhookSecret',
    'workspace.email.connection.provisionWebhook'
  )
  AND (
    (
      jsonb_typeof("result" -> 'input') = 'object'
      AND ("result" -> 'input') ?| ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
    )
    OR (
      jsonb_typeof("result" -> 'originalInput') = 'object'
      AND ("result" -> 'originalInput') ?| ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
    )
  )
) OR (
  "action" IN (
    'workspace.approval.batchApprove',
    'workspace.approval.batchReject'
  )
  AND jsonb_typeof("result") = 'object'
  AND jsonb_typeof("result" -> 'results') = 'array'
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements("result" -> 'results') AS elem
    WHERE jsonb_typeof(elem) = 'object'
      AND jsonb_typeof(elem -> 'approval') = 'object'
      AND (elem -> 'approval' ->> 'action') IN (
        'workspace.email.connection.connect',
        'workspace.email.connection.setWebhookSecret',
        'workspace.email.connection.provisionWebhook'
      )
      AND (
        (
          jsonb_typeof(elem -> 'approval' -> 'input') = 'object'
          AND (elem -> 'approval' -> 'input') ?| ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
        )
        OR (
          jsonb_typeof(elem -> 'approval' -> 'originalInput') = 'object'
          AND (elem -> 'approval' -> 'originalInput') ?| ARRAY['apiKey', 'webhookSecret', 'secret', 'secrets', 'credentials', 'token']
        )
      )
  )
);
