export enum Plan {
  STARTER = "STARTER",
  BUSINESS = "BUSINESS",
  AUTOPILOT = "AUTOPILOT",
}

export enum Billing {
  MONTHLY = "MONTHLY",
  YEARLY = "YEARLY",
}

export enum Currency {
  INR = "INR",
  USD = "USD",
}

// Amount charged per billing cycle (monthly = charged every month, yearly = charged once for the year).
// The website sells in USD: yearly is monthly x 12 with 10% off, matching the pricing page.
// INR holds the old prices and is no longer sold: CreateSubscriptionDto only accepts USD.
export const PlanPrices: Record<Plan, Record<Currency, Record<Billing, number>>> = {
  [Plan.STARTER]: {
    [Currency.INR]: { [Billing.MONTHLY]: 2500, [Billing.YEARLY]: 24000 },
    [Currency.USD]: { [Billing.MONTHLY]: 107, [Billing.YEARLY]: 1156 },
  },
  [Plan.BUSINESS]: {
    [Currency.INR]: { [Billing.MONTHLY]: 6500, [Billing.YEARLY]: 62400 },
    [Currency.USD]: { [Billing.MONTHLY]: 107, [Billing.YEARLY]: 1156 },
  },
  [Plan.AUTOPILOT]: {
    [Currency.INR]: { [Billing.MONTHLY]: 10000, [Billing.YEARLY]: 96000 },
    [Currency.USD]: { [Billing.MONTHLY]: 193, [Billing.YEARLY]: 2084 },
  },
};
