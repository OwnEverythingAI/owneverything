UPDATE "github_repositories"
SET "workspace_selected" = false
WHERE "enabled" = false AND "workspace_selected" = true;
