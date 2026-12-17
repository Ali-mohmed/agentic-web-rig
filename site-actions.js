// The page's own state: the last report the gate produced. The page's form and the
// assistant's site actions both go through these functions, so they obey the same rules.

import { auditUrl } from "./gate.js";

function summarise(report) {
  if (!report) return null;
  return {
    url: report.url,
    verdict: report.verdict,
    version: report.version,
    page_title: report.page.title,
    fetched_via: report.fetchedVia,
    checks: report.checks.map((c) => ({ id: c.id, name: c.name, verdict: c.verdict, summary: c.plain })),
    problems: report.checks.flatMap((c) => c.findings.map((f) => ({ check: c.name, where: f.where, what: f.what, cost: f.cost }))),
    limits: report.limits,
  };
}

export class Page {
  static report = null;
  static running = false;

  static setReport(report) {
    Page.report = report;
    return report;
  }

  static getState() {
    return {
      title: document.title,
      has_report: Boolean(Page.report),
      running: Page.running,
      report: summarise(Page.report),
    };
  }

  /** Run the four deterministic checks on one address. No model is involved. */
  static async runAudit(url) {
    const value = String(url ?? "").trim();
    if (!value) {
      return { ok: false, reason: "Give the address of the page to check, such as https://example.com/ar", field: "url" };
    }
    if (!/^https?:\/\//i.test(value) && !/^[\w.-]+\.[a-z]{2,}/i.test(value)) {
      return { ok: false, reason: "That is not a web address. Give a full URL such as https://example.com/ar", field: "url" };
    }
    Page.running = true;
    try {
      const report = await auditUrl(value, { timeoutMs: 4000, maxAttempts: 3 });
      Page.setReport(report);
      if (typeof window !== "undefined" && window.gate && window.gate.renderReport) {
        window.gate.renderReport(report);
        const field = document.querySelector("#gate-url");
        if (field) field.value = report.url;
        const status = document.querySelector("#gate-status");
        if (status) status.textContent = "Checked " + report.url + ".";
      }
      return { ok: true, ...Page.getState() };
    } catch (error) {
      return { ok: false, reason: String(error && error.message ? error.message : error) };
    } finally {
      Page.running = false;
    }
  }

  static start() {
    const field = document.querySelector("#gate-url");
    if (field && Page.report) field.value = Page.report.url;
  }
}

if (typeof window !== "undefined") {
  Page.start();
}

class SiteActions {
  static registerActions(actions) {
    actions.register(SiteActions.readAction());
    actions.register(SiteActions.auditAction());
  }

  static readAction() {
    return {
      name: "get_page_state",
      description: "Read the latest Arabic readiness report on this page: the four check results and every problem found. Call it before answering anything about a report.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => Page.getState(),
    };
  }

  static auditAction() {
    return {
      name: "run_audit",
      description: "Run the four deterministic checks (right-to-left layout, Arabic fonts, number direction, clipped text) on one web address and return the measured report. Call it when the visitor asks for a page to be checked.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["url"],
        properties: {
          url: { type: "string", minLength: 4, maxLength: 400, description: "The full address of the page to check, such as https://example.com/ar" },
        },
      },
      execute: (args) => Page.runAudit(args && args.url),
    };
  }
}

export const registerActions = SiteActions.registerActions;
