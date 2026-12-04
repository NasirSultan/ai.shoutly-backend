import { validateSync } from "class-validator";
import { CreateSubscriptionDto } from "./dto/create-subscription.dto";

const errorsFor = (currency: string) =>
  validateSync(Object.assign(new CreateSubscriptionDto(), { plan: "STARTER", billing: "MONTHLY", currency }));

describe("CreateSubscriptionDto", () => {
  it("accepts USD", () => {
    expect(errorsFor("USD")).toHaveLength(0);
  });

  it("rejects INR, which still has the old prices", () => {
    expect(errorsFor("INR")[0].property).toBe("currency");
  });
});
