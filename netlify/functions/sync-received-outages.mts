import { syncReceivedOutagesForAllUsers } from "../../src/lib/outage-sync";

/**
 * Netlify Scheduled Function — keeps received/shared project outage start times
 * accurate in Supabase even while no browser is open (overnight / weekends).
 *
 * Skips any user whose dashboard already synced in the last 10 minutes so open
 * browsers incur zero extra Ruijie API calls.
 */
export default async function handler() {
  const started = Date.now();
  try {
    const summary = await syncReceivedOutagesForAllUsers();
    console.log(
      `[sync-received-outages] ${Date.now() - started}ms ` +
        `users=${summary.usersChecked} skippedRecent=${summary.usersSkippedRecent} ` +
        `groups=${summary.receivedGroupsObserved} rateLimited=${summary.rateLimited}`
    );
  } catch (e) {
    console.error(
      "[sync-received-outages] failed:",
      e instanceof Error ? e.message : e
    );
  }
}

export const config = {
  schedule: "*/15 * * * *",
};
