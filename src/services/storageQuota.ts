import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { publishers, publisherStorageUsage } from "../db/schema.js";

// Per-publisher storage quota (#234)
//
// MAX_FILE_SIZE_MB bounds a single upload; this bounds the total retained bytes
// a publisher may accumulate. Reservations are made atomically in a transaction
// (row-locked on the publisher) *before* the storage write so concurrent uploads
// can't overshoot the quota, then finalized (bytes committed) on success or
// released on failure.
// ---------------------------------------------------------------------------

export type QuotaReservation = {
  publisherId: string;
  sizeBytes: number;
  quotaBytes: number;
};

export type QuotaResult =
  | { ok: true; reservation: QuotaReservation }
  | { ok: false; error: "quota_exceeded"; usedBytes: number; quotaBytes: number };

/**
 * Atomically reserve `sizeBytes` against a publisher's storage quota. Locks the
 * publisher row so concurrent reservations serialize, checks the retained total
 * plus the new bytes against the quota, and records the reservation. Returns a
 * `quota_exceeded` result (without reserving) when the upload would overshoot.
 */
export async function reserveStorageQuota(
  publisherId: string,
  sizeBytes: number,
): Promise<QuotaResult> {
  return db.transaction(async (tx): Promise<QuotaResult> => {
    const [account] = await tx.select({ quota: publishers.storageQuotaBytes })
      .from(publishers).where(eq(publishers.id, publisherId)).for("update").limit(1);
    if (!account) {
      // Unknown publisher: treat as zero quota so the caller fails closed.
      return { ok: false, error: "quota_exceeded", usedBytes: 0, quotaBytes: 0 };
    }

    await tx.insert(publisherStorageUsage).values({ publisherId }).onConflictDoNothing();
    const [publisher] = await tx.select({
      storageUsedBytes: publisherStorageUsage.usedBytes,
      storageReservedBytes: publisherStorageUsage.reservedBytes,
    }).from(publisherStorageUsage).where(eq(publisherStorageUsage.publisherId, publisherId))
      .for("update").limit(1);
    const quotaBytes = account.quota;
    const usedBytes = publisher.storageUsedBytes + publisher.storageReservedBytes;
    if (usedBytes + sizeBytes > quotaBytes) {
      return { ok: false, error: "quota_exceeded", usedBytes, quotaBytes };
    }

    await tx
      .update(publisherStorageUsage)
      .set({ reservedBytes: publisher.storageReservedBytes + sizeBytes })
      .where(eq(publisherStorageUsage.publisherId, publisherId));

    return { ok: true, reservation: { publisherId, sizeBytes, quotaBytes } };
  });
}

/**
 * Finalize a reservation after a successful storage write: move the reserved
 * bytes into the committed `storageUsedBytes` total.
 */
export async function finalizeStorageQuota(reservation: QuotaReservation): Promise<void> {
  await db.transaction(async (tx) => {
    const [publisher] = await tx
      .select({
        storageReservedBytes: publisherStorageUsage.reservedBytes,
        storageUsedBytes: publisherStorageUsage.usedBytes,
      })
      .from(publisherStorageUsage)
      .where(eq(publisherStorageUsage.publisherId, reservation.publisherId))
      .for("update")
      .limit(1);
    if (!publisher) return;

    await tx
      .update(publisherStorageUsage)
      .set({
        reservedBytes: Math.max(0, publisher.storageReservedBytes - reservation.sizeBytes),
        usedBytes: publisher.storageUsedBytes + reservation.sizeBytes,
      })
      .where(eq(publisherStorageUsage.publisherId, reservation.publisherId));
  });
}

/**
 * Release a reservation without committing it (upload failed or was rolled
 * back). Idempotent-safe: never drops the reserved total below zero.
 */
export async function releaseStorageQuota(reservation: QuotaReservation): Promise<void> {
  await db.transaction(async (tx) => {
    const [publisher] = await tx
      .select({ storageReservedBytes: publisherStorageUsage.reservedBytes })
      .from(publisherStorageUsage)
      .where(eq(publisherStorageUsage.publisherId, reservation.publisherId))
      .for("update")
      .limit(1);
    if (!publisher) return;

    await tx
      .update(publisherStorageUsage)
      .set({
        reservedBytes: Math.max(0, publisher.storageReservedBytes - reservation.sizeBytes),
      })
      .where(eq(publisherStorageUsage.publisherId, reservation.publisherId));
  });
}
