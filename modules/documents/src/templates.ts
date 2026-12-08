const placeholders: Record<string, (values: TemplateValues) => string> = {
  title: (v) => v.title,
  date: (v) => v.date,
  author: (v) => v.author,
};
export interface TemplateValues {
  title: string;
  date: string;
  author: string;
}
/**
 * Substitute `{{title}}`, `{{date}}` and `{{author}}` once, at creation.
 * Unknown placeholders stay as written. Substituted values are not scanned
 * again, so a title containing `{{date}}` is kept literally.
 */
export function applyTemplate(body: string, values: TemplateValues): string {
  return body.replace(/\{\{\s*(title|date|author)\s*\}\}/g, (_, key: string) =>
    placeholders[key]!(values),
  );
}
