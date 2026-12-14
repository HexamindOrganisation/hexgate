// Better Auth's users are throwaway: platform-api keeps the lasting identities.
// A user row left behind would still match a later sign-in by email, and with
// account linking off that sign-in is refused for good: an IdP that recreates
// a person (new sub, same email), or another company's IdP user who sets that
// address on themselves, would lock the email out. So no user outlives its
// sessions for long.
import type { Auth } from "./auth.ts";

type Adapter = Awaited<Auth["$context"]>["adapter"];
type Db = Adapter | Parameters<Parameters<Adapter["transaction"]>[0]>[0];

/** A user this young may be mid-sign-in (created, session not yet written); the sweep leaves it. */
const GRACE_MS = 5 * 60 * 1000;

/** Deletes these users with their sessions and accounts. */
export async function deleteUsers(db: Db, userIds: string[]) {
  if (!userIds.length) return;
  const byUser = [{ field: "userId", operator: "in" as const, value: userIds }];
  await db.deleteMany({ model: "session", where: byUser });
  await db.deleteMany({ model: "account", where: byUser });
  await db.deleteMany({ model: "user", where: [{ field: "id", operator: "in", value: userIds }] });
}

/** Deletes every user, except `keep`, that has no unexpired session and is older than the grace period. */
export async function sweepStaleUsers(adapter: Adapter, keep: string[]) {
  const now = new Date();
  const live = await adapter.findMany<{ userId: string }>({
    model: "session",
    where: [{ field: "expiresAt", operator: "gt", value: now }],
    limit: 10_000,
  });
  const stale = await adapter.findMany<{ id: string }>({
    model: "user",
    where: [
      { field: "id", operator: "not_in", value: [...keep, ...live.map(s => s.userId)] },
      { field: "createdAt", operator: "lt", value: new Date(now.getTime() - GRACE_MS) },
    ],
    limit: 1_000,
  });
  await adapter.transaction(tx => deleteUsers(tx, stale.map(u => u.id)));
}
