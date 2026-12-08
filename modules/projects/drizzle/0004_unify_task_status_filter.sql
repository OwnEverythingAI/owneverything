-- ADR 0061: unify saved task view status filters by moving `statusKey` back to `status`.
UPDATE "project_task_views"
SET "filters" = ("filters" - 'statusKey') || jsonb_build_object('status', "filters"->'statusKey')
WHERE "filters" ->> 'statusKey' IS NOT NULL;
