-- ADR 0059: a saved view's `status` filter now names a compatibility family.
-- Views saved earlier matched one exact status key, so keep that meaning by
-- moving the stored value to `statusKey`.
UPDATE "project_task_views"
SET "filters" = ("filters" - 'status') || jsonb_build_object('statusKey', "filters"->'status')
WHERE "filters" ->> 'status' IS NOT NULL;
