/**
 * What a direct call's ring sets off besides its WebSocket events (§9.7,
 * §10.1, §10.3 *Calls*), as the {@link RingHooks} of the call registry:
 *
 *  - when a ring starts, the **ring push** to each of the callee's
 *    subscriptions whose device key has no live connection (the sender judges
 *    that, and that the call still rings, at every attempt);
 *  - when it ends, for any reason (`answered` on a device, `declined`,
 *    `cancelled`, `missed`), the **ring-ended push** to exactly the
 *    subscriptions that were sent the ring push, connected or not;
 *  - when it ends `missed` or `cancelled`, the callee's **`missedCall` feed
 *    entry** (with `notification.created` to their connections, as for every
 *    entry, §10.1) and the **missed-call push**, which, like a feed entry's,
 *    goes only while the callee has no live connection.
 *
 * The callee is always a user of this provider: it hosts the call because it
 * is the callee's home (§9.7). Every push is fire-and-forget through
 * {@link sendPushToRecipient}, which re-checks each one (§10.3).
 */
import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import type { CallRegistry, DirectCall, RingHooks, RingOutcome } from "./calls.ts";
import { createMissedCallNotification } from "./notifications-feed.ts";
import { type PushDeps, type PushFetch, sendPushToRecipient } from "./push-send.ts";
import type { Hub } from "./ws-hub.ts";

export interface RingNotifierDeps {
  readonly db: Db;
  readonly config: Config;
  readonly hub: Hub;
  /** Where the ring push re-checks that the call still rings. */
  readonly calls: CallRegistry;
  /** The push transport; the guarded production one when absent. */
  readonly pushFetch?: PushFetch;
}

/** The ring hooks that push and record missed calls (see the module doc). */
export function createRingNotifier(deps: RingNotifierDeps): RingHooks {
  const { db, config, hub, calls, pushFetch } = deps;
  const pushDeps: PushDeps = { db, config, hub, calls };
  /** Per ringing call: the subscriptions its ring push was sent to. */
  const ringPushed = new Map<string, Set<string>>();

  return {
    started(call: DirectCall): void {
      const sent = new Set<string>();
      ringPushed.set(call.id, sent);
      void sendPushToRecipient(
        pushDeps,
        call.callee,
        { kind: "ring", callId: call.id, dmId: call.dmId },
        {},
        pushFetch,
        // A ring push is checked to still ring right before it is sent, so none
        // is recorded once the ring has ended: the set is complete by then.
        { onSending: (id) => sent.add(id) },
      );
    },

    ended(call: DirectCall, outcome: RingOutcome): void {
      const sent = ringPushed.get(call.id);
      ringPushed.delete(call.id);
      if (sent !== undefined && sent.size > 0) {
        void sendPushToRecipient(
          pushDeps,
          call.callee,
          {
            kind: "callEnded",
            callId: call.id,
            dmId: call.dmId,
            reason: outcome,
            subscriptionIds: sent,
          },
          {},
          pushFetch,
        );
      }
      if (outcome !== "missed" && outcome !== "cancelled") return;

      const at = call.callee.lastIndexOf("@");
      const entry = createMissedCallNotification(db, {
        recipient: call.callee.slice(0, at),
        callId: call.id,
        dmId: call.dmId,
        caller: call.caller,
        video: call.video,
      });
      if (entry !== null) {
        hub.publishToActor(call.callee, {
          type: "notification.created",
          data: { notification: entry },
        });
      }
      void sendPushToRecipient(
        pushDeps,
        call.callee,
        {
          kind: "missedCall",
          callId: call.id,
          dmId: call.dmId,
          caller: call.caller,
          video: call.video,
          notificationId: entry?.id ?? null,
        },
        {},
        pushFetch,
      );
    },
  };
}
