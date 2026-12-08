/**
 * Step 20: the plan screen rendered to HTML (no browser): plan, usage and reset date, a meter
 * that turns red at the limit, and NO checkout (no card fields, no Stripe link).
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MyPlan } from "../src/plan-types";
import { MyPlanView, usageLevel } from "../widgets/my-plan";

const plan: MyPlan = {
  plan: "free",
  name: "Free",
  price_usd: 0,
  status: "active",
  month: "2026-12",
  used: 300,
  limit: 300,
  resets_on: "2027-01-01",
  background_jobs: false,
  can_upgrade: true,
  pricing_url: "https://example.workers.dev/pricing",
};

describe("My plan screen", () => {
  it("shows the plan, the usage and when it resets", () => {
    const html = renderToStaticMarkup(<MyPlanView plan={plan} />);
    expect(html).toContain("Free plan");
    expect(html).toContain("300 of 300 units (100%)");
    expect(html).toContain("resets on 2027-01-01");
    expect(html).toContain("not on this plan");
    expect(html).toContain('class="meter full"');
  });

  it("has no checkout inside: no card fields, no Stripe link, no form", () => {
    const html = renderToStaticMarkup(<MyPlanView plan={{ ...plan, plan: "team", name: "Team", price_usd: 29, used: 10, limit: 5000 }} onSeePlans={() => {}} />);
    expect(html).not.toMatch(/<form|<input|checkout\.stripe\.com|card number/i);
    expect(html).toContain("See plans");
  });

  it("a member is told only an owner or admin can change the plan; a cancelled plan says so", () => {
    expect(renderToStaticMarkup(<MyPlanView plan={{ ...plan, can_upgrade: false }} />)).toContain("Only a company owner or admin can change the plan.");
    expect(renderToStaticMarkup(<MyPlanView plan={{ ...plan, status: "canceled" }} />)).toContain("The subscription was cancelled.");
  });

  it("usage levels: ok below 80%, high from 80%, full at the limit", () => {
    expect(usageLevel(10, 100)).toEqual({ pct: 10, level: "ok" });
    expect(usageLevel(85, 100)).toEqual({ pct: 85, level: "high" });
    expect(usageLevel(120, 100)).toEqual({ pct: 100, level: "full" });
  });
});
