import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { resources, verificationSpendBudget as budget } from "../db/schema.js";
import { config } from "../config.js";
import { AppError } from "../lib/errors.js";
import { estimateCostUsd } from "./verificationService.js";

type Reservation = { reservationId: string; amount?: number };

export async function reserveVerificationSpend(): Promise<Reservation> {
  const reservationId = new Date().toISOString().slice(0, 10);
  // Allow for multibyte text and the fixed prompt in addition to the output cap.
  const amount = estimateCostUsd(44000, 1024);
  const limit = config.VERIFICATION_DAILY_SPEND_LIMIT_USD;
  return db.transaction(async (tx) => {
    await tx.insert(budget).values({ budgetDate: reservationId }).onConflictDoNothing();
    const [row] = await tx.update(budget).set({
      reservedSpend: sql`(${budget.reservedSpend}::numeric + ${amount}::numeric)::text`,
      updatedAt: new Date(),
    }).where(sql`${budget.budgetDate} = ${reservationId}
      AND ${limit}::numeric > 0
      AND ${budget.reservedSpend}::numeric + ${budget.consumedSpend}::numeric
        + ${amount}::numeric <= ${limit}::numeric`).returning();
    if (!row) throw new AppError("BUDGET_EXCEEDED", "Daily verification spend limit reached");
    return { reservationId, amount };
  });
}

export async function releaseVerificationSpend(
  reservation: Reservation, settlement?: { consumed: boolean; amount: number },
): Promise<void> {
  const amount = reservation.amount;
  if (amount === undefined) throw new Error("Missing reservation amount");
  const cost = settlement?.consumed ? settlement.amount : 0;
  const [row] = await db.update(budget).set({
    reservedSpend: sql`(${budget.reservedSpend}::numeric - ${amount}::numeric)::text`,
    consumedSpend: sql`(${budget.consumedSpend}::numeric + ${cost}::numeric)::text`,
    updatedAt: new Date(),
  }).where(eq(budget.budgetDate, reservation.reservationId)).returning();
  if (!row) throw new Error("Missing budget for verification date");
}

export async function claimVerificationGeneration(id: string): Promise<number> {
  const [row] = await db.update(resources).set({
    verificationGeneration: sql`${resources.verificationGeneration} + 1`,
  }).where(eq(resources.id, id)).returning({ generation: resources.verificationGeneration });
  if (!row) throw new AppError("NOT_FOUND", "Resource not found");
  return row.generation;
}
