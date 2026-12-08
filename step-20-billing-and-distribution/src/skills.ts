import { type Skill, type SkillReadResult, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { forTenant } from "./orders";
import { type Playbook, readPlaybook, renderPlaybookSkill } from "./playbook";
import type { Sql } from "./sales";
import type { TenantContext } from "./tenant";

/**
 * Skills over MCP (step 10). A skill is a short, reusable PROCEDURE the model reads
 * when a task calls for it ("how do we do a monthly sales review?"), served by the
 * same /mcp server. Tools do things; a skill says how and when to use them together.
 *
 * Two skills, both listed by `skills/list`:
 * - monthly-sales-review: the same for every company, kept in the code (a constant).
 *   It holds no company data.
 * - company-playbook: built per request from THIS company's playbook (Neon, under
 *   row-level security). Another company's playbook can't be listed, got or read,
 *   because the source below only ever sees the signed-in company.
 *
 * Which tool descriptions point to a skill: the procedure ("first fetch X, then Y") lives
 * here, in one place, instead of being repeated in every tool description.
 */

export const SHARED_SKILL_NAME = "monthly-sales-review";
export const COMPANY_SKILL_NAME = "company-playbook";

const MONTHLY_SALES_REVIEW = `---
name: monthly-sales-review
description: How to run a monthly sales review for the signed-in company with Stockroom's tools, covering which tools to call, in which order, and how to write the summary. Use it when the user asks for a monthly review, a sales recap or "how did we do this month".
---

# Monthly sales review

Follow these steps, in order. Use only Stockroom's tools; never invent a figure.

1. **Pick the period.** If the user didn't name a month, use the most recent complete calendar month. Say which dates you used (from and to, YYYY-MM-DD).
2. **Show the review dashboard.** Call show_dashboard ONCE for the period with the panels kpis (the change vs the previous month), breakdown by product (top 5), breakdown by customer (top 5) and recent_orders (10). Title it "<Month year> sales review". This one screen replaces separate charts. Only if show_dashboard fails, fall back to get_sales_summary (month, product, customer) and list_orders for the same dates.
3. **Look at the orders behind the numbers.** The recent_orders panel shows the latest 10. If the user wants every order, call list_orders for the same dates and follow next_cursor; otherwise say there may be more.
4. **Check the company's own rules.** If the company-playbook skill exists, read it and compare the figures with its sales targets. Search the policies (search_sales_policy) only when a rule is relevant to something you saw.
5. **Write the summary** using templates/report.md: the headline figure, the best and weakest product and customer, anything above or below target, and two or three suggestions.
6. **Be honest about gaps.** If a tool returned no data or an error, say so; do not fill the gap with a guess.

Do not place or change orders, settings or members during a review unless the user asks for it separately.
`;

const REPORT_TEMPLATE = `# Monthly sales review: <month year>

**Headline:** revenue PKR <total> from <orders> orders (<change vs the previous month, if you have it>).

## What sold
- Best product: <name>, PKR <revenue>
- Weakest product: <name>, PKR <revenue>

## Who bought
- Best customer: <name>, PKR <revenue>
- Customers with no order this month: <names or "none">

## Against the company's targets
<one line per target from the company-playbook skill, or "No targets set yet.">

## Suggestions
1. <suggestion>
2. <suggestion>

## Still needs a person
<sign-off steps from the playbook that are not done yet, or "nothing">
`;

/** The shared skill's files, built once (the content is a constant, the same for everyone). */
const SHARED_FILES = { "SKILL.md": MONTHLY_SALES_REVIEW, "templates/report.md": REPORT_TEMPLATE };

/** Everything this request's caller may see, each skill with its files' text by URI. */
export interface SkillView {
  skills: Skill[];
  files: Map<string, string>;
}

export async function buildSkillView(playbook: Playbook | null): Promise<SkillView> {
  const companyFiles = { "SKILL.md": renderPlaybookSkill(playbook) };
  const skills = [await skillEntry(SHARED_SKILL_NAME, SHARED_FILES), await skillEntry(COMPANY_SKILL_NAME, companyFiles)];
  const files = new Map<string, string>();
  for (const [name, set] of [
    [SHARED_SKILL_NAME, SHARED_FILES],
    [COMPANY_SKILL_NAME, companyFiles],
  ] as const) {
    for (const [path, text] of Object.entries(set)) files.set(`skill://${name}/${path}`, text);
  }
  return { skills, files };
}

/**
 * The skill source for ONE request and ONE company. It is built inside the per-request
 * server, from the company the auth gate verified, so it has no way to ask for another
 * company's playbook: the query runs under row-level security for `tenant.orgId`.
 */
export function companySkillSource(tenant: TenantContext, db: () => Promise<Sql>): SkillSource {
  // One read per request, shared by list / get / read (a tool call can use all three).
  let view: Promise<SkillView> | undefined;
  const load = () =>
    (view ??= (async () => buildSkillView(await forTenant(await db(), tenant.orgId, (tx) => readPlaybook(tx, tenant.orgId))))());

  return {
    async list() {
      return { skills: (await load()).skills };
    },
    async get(uri) {
      return (await load()).skills.find((s) => s.uri === uri);
    },
    async read(uri): Promise<SkillReadResult | undefined> {
      const text = (await load()).files.get(uri);
      return text === undefined ? undefined : { text, mimeType: uri.endsWith(".md") ? "text/markdown" : "text/plain" };
    },
  };
}

/**
 * Attaches the skills extension to a freshly built McpServer (before it connects).
 * `private` and `ttlMs: 0`: what the list says depends on the caller's company, so no
 * shared cache may keep it, and a client asks again each time (book lesson 20.12).
 */
export function attachSkills(server: Parameters<SkillsExtension["attach"]>[0], tenant: TenantContext, db: () => Promise<Sql>): void {
  new SkillsExtension({
    source: companySkillSource(tenant, db),
    cacheHint: { ttlMs: 0, cacheScope: "private" },
    strict: true,
  }).attach(server);
}
