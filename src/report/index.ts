import { ReportSchema, type Report } from "../types.js";
import { renderMarkdown } from "./markdown.js";

export { code, renderMarkdown, targetLabel } from "./markdown.js";

export type ReportFormat = "markdown" | "json";

/** JSON report for machines (FR-9). Validated against ReportSchema before it leaves. */
export function renderJson(report: Report): string {
  return JSON.stringify(ReportSchema.parse(report), null, 2) + "\n";
}

export function render(report: Report, format: ReportFormat): string {
  return format === "json" ? renderJson(report) : renderMarkdown(report);
}
