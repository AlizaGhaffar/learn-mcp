import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { MyPlan } from "../src/plan-types";
import { Frame, useWidget } from "./shared";
import "./styles.css";

/**
 * The company's plan and this month's usage. Deliberately NO checkout here (book
 * lesson 20.15): the screen only shows numbers. "See plans" opens the public pricing page in
 * the browser through the host (openLink); paying happens on Stripe's own page, started by
 * an owner or admin asking the assistant to upgrade.
 */

/** Share of the month's units used, 0 to 100, and a word for how close the limit is. */
export function usageLevel(used: number, limit: number): { pct: number; level: "ok" | "high" | "full" } {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
  return { pct, level: pct >= 100 ? "full" : pct >= 80 ? "high" : "ok" };
}

export function MyPlanView({ plan, onSeePlans }: { plan: MyPlan; onSeePlans?: () => void }) {
  const { pct, level } = usageLevel(plan.used, plan.limit);
  return (
    <>
      <h2>
        {plan.name} plan {plan.price_usd > 0 ? <span className="sub">· ${plan.price_usd} / month</span> : <span className="sub">· free</span>}
      </h2>
      {plan.status !== "active" && (
        <p className="notice error" role="status">
          {plan.status === "past_due" ? "Payment is overdue: Stripe is retrying the card." : "The subscription was cancelled."}
        </p>
      )}
      <p className="sub">
        Usage in {plan.month}: {plan.used.toLocaleString("en-US")} of {plan.limit.toLocaleString("en-US")} units ({pct}%) · resets on {plan.resets_on}
      </p>
      <div className={`meter ${level}`} role="meter" aria-valuemin={0} aria-valuemax={plan.limit} aria-valuenow={plan.used} aria-label="Units used this month">
        <span style={{ width: `${pct}%` }} />
      </div>
      <p className="sub">Purchase orders: {plan.background_jobs ? "included" : "not on this plan (Team or Business)"}</p>
      <p className="sub">{plan.can_upgrade ? "To upgrade, ask the assistant to upgrade the plan: payment opens on Stripe's page." : "Only a company owner or admin can change the plan."}</p>
      {onSeePlans && (
        <button type="button" className="secondary" onClick={onSeePlans}>
          See plans
        </button>
      )}
    </>
  );
}

function MyPlanWidget() {
  const { app, outcome, connectionError } = useWidget<MyPlan>("My plan");
  const plan = outcome?.data;
  return (
    <Frame title="My plan" waiting={!outcome && !connectionError} error={connectionError?.message ?? outcome?.error}>
      {plan && <MyPlanView plan={plan} onSeePlans={app ? () => void app.openLink({ url: plan.pricing_url }) : undefined} />}
    </Frame>
  );
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <MyPlanWidget />
    </StrictMode>,
  );
}
