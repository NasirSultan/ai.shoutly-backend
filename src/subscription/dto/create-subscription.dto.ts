import { IsEnum, IsIn } from "class-validator";
import { Plan, Billing, Currency } from "../subscription.constants";

export class CreateSubscriptionDto {
  @IsEnum(Plan)
  plan: Plan;

  @IsEnum(Billing)
  billing: Billing;

  // Plans are sold in USD only; INR stays in the enum for old payments.
  @IsIn([Currency.USD], { message: "Plans can only be paid in USD." })
  currency: Currency;
}
