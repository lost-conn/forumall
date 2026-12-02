/**
 * Loading the replies to a DM message (§7.4 "Replies").
 *
 * The parent is (holder, `id`), and its replies may be held by both providers:
 * the ones the caller received by its home provider, the ones it sent by the
 * counterparty's. So both are asked, with the parent's holder as `provider`,
 * and each page is folded under the provider that served it
 * (`dm-server-copies.ts`), never merged with the other's.
 */
import { fetchDmReplies } from "../../lib/dm-api.ts";
import type { DmMessageRef } from "../../lib/dm-reference.ts";
import { domainOf } from "../../lib/federation.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import { dmRereadScope, dmRereads } from "../../stores/message-rereads.ts";
import { DM_COUNTERPARTY_HISTORY_TIMEOUT_MS } from "./dm-counterparty-history.ts";
import { type DmCopyContext, foldDmPage } from "./dm-server-copies.ts";

/** How many replies one listing asks for. */
export const DM_REPLIES_PAGE_SIZE = 50;

export interface LoadDmRepliesArgs {
  copies: DmCopyContext;
  parent: DmMessageRef;
  /** The home client: the caller's own provider. */
  home: OfscpClient;
  /** The counterparty's provider, or `null` when that is the home provider. */
  counterpartyClient: () => Promise<OfscpClient | null>;
  /** Whether the answers may still be written to the stores (the same sign-in). */
  ownsStores: () => boolean;
}

/**
 * Read the replies to `parent` from both participants' providers and fold what
 * each returns. A page that arrives is folded even when the other provider's
 * read fails; the first failure is then thrown.
 */
export async function loadDmReplies(args: LoadDmRepliesArgs): Promise<void> {
  const { copies, parent } = args;
  const read = async (client: OfscpClient | null, holder: string): Promise<void> => {
    if (client === null) return;
    const page = await fetchDmReplies(client, copies.dmId, parent.id, {
      limit: DM_REPLIES_PAGE_SIZE,
      provider: parent.holder,
      ...(holder !== domainOf(copies.me) ? { timeoutMs: DM_COUNTERPARTY_HISTORY_TIMEOUT_MS } : {}),
    });
    if (!args.ownsStores()) return;
    // Where each reply was read, to re-read it there (§5.8, `dm-reread.ts`).
    dmRereads.note(
      dmRereadScope(copies.dmId, holder),
      page.messages.map((m) => m.id),
      {
        listing: { kind: "replies", parentId: parent.id, provider: parent.holder },
        direction: "forward",
      },
    );
    foldDmPage(copies, holder, page.messages);
  };
  const results = await Promise.allSettled([
    read(args.home, domainOf(copies.me)),
    args.counterpartyClient().then((client) => read(client, domainOf(copies.counterparty))),
  ]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}
