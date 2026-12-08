/**
 * Step 20: what get_my_plan returns (its structuredContent). No imports, so the widget can use
 * the type without pulling Worker code into its bundle.
 */
export interface MyPlan {
  plan: "free" | "team" | "business";
  name: string;
  price_usd: number;
  status: "active" | "past_due" | "canceled";
  month: string; // usage month, "2026-12"
  used: number;
  limit: number;
  resets_on: string; // YYYY-MM-DD
  background_jobs: boolean;
  /** Owners and admins may upgrade; everyone else is told to ask one. */
  can_upgrade: boolean;
  pricing_url: string;
}
