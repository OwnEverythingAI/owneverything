import type { Options } from "./web-data.ts";

export function LinkFields({
  options,
  companyId,
  projectId,
  onChange,
  disabled,
}: {
  options: Options;
  companyId: string;
  projectId: string;
  onChange: (company: string, project: string) => void;
  disabled: boolean;
}) {
  return (
    <>
      <label>
        Company
        <select
          aria-label="Company"
          disabled={disabled}
          value={companyId}
          onChange={(e) => onChange(e.target.value, "")}
        >
          <option value="">No company</option>
          {options.companies.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
          {companyId && !options.companies.some((c) => c.id === companyId) && (
            <option value={companyId}>Linked company unavailable</option>
          )}
        </select>
      </label>
      <label>
        Project
        <select
          aria-label="Project"
          disabled={disabled}
          value={projectId}
          onChange={(e) => {
            const project = options.projects.find(
              (p) => p.id === e.target.value,
            );
            onChange(project?.companyId ?? companyId, e.target.value);
          }}
        >
          <option value="">No project</option>
          {options.projects
            .filter(
              (p) => !companyId || !p.companyId || p.companyId === companyId,
            )
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          {projectId && !options.projects.some((p) => p.id === projectId) && (
            <option value={projectId}>Linked project unavailable</option>
          )}
        </select>
      </label>
    </>
  );
}
