/**
 * The operator's commands for a disputed group ownership (spec §5.7 "The group's
 * owner"): what they list, change and refuse, what they say they changed, and whom
 * the server tells. How a command reaches the server: `operator-socket.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Member, groupObjectUri } from "@forumall/shared";

import type { Db } from "../src/db/index.ts";
import type { OperatorCommand } from "../src/operator/command-line.ts";
import { runCommand } from "../src/operator/commands.ts";
import { OperatorRefusal } from "../src/provider/ownership-settlement.ts";
import {
  type App,
  DOMAIN,
  type MembershipApp,
  createGroup,
  ref,
  registerUserWithKey,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";
import {
  CREATED,
  type Row,
  addGroup,
  addGuest,
  boot,
  marks,
  roles,
  rows,
} from "./helpers/old-group-owners.ts";
import * as ws from "./helpers/ws-harness.ts";

const freshApp = useMembershipApp("ownership-settlement");

const at = (handle: string, domain = DOMAIN) => `${handle}@${domain}`;
const [ALICE, BOB, CAROL, DAN, GUEST] = ["alice", "bob", "carol", "dan", "guest_a"].map((h) =>
  at(h),
) as [string, string, string, string, string];
const REMOTE = at("rita", "other.test");

/** An app with the full accounts alice, bob, carol and dan and group `g` of `owner`. */
function setup(name: string, owner: string, members: Row[], env?: Record<string, string>) {
  const b = freshApp(name, env);
  for (const handle of ["alice", "bob", "carol", "dan"]) addAccount(b.db, handle);
  addGroup(b.db, "g", owner, ...members);
  return b;
}

function addAccount(db: Db, handle: string): void {
  db.sqlite.prepare("INSERT INTO users (handle, created_at) VALUES (?, ?)").run(handle, CREATED);
}

function run(b: MembershipApp, command: OperatorCommand) {
  const log: string[] = [];
  const ctx = { config: b.config, db: b.db, hub: b.app.__hub };
  const lines = runCommand(ctx, command, (line) => log.push(line));
  return { lines, log };
}

const settle = (b: MembershipApp, user: string, groupId = "g") =>
  run(b, { command: "settle", groupId, user });
const add = (b: MembershipApp, user: string, groupId = "g") =>
  run(b, { command: "add-member", groupId, user });
const remove = (b: MembershipApp, confirmed = true, groupId = "g") =>
  run(b, { command: "remove", groupId, confirmed });
const list = (b: MembershipApp) => run(b, { command: "list" }).lines;

const ownerOf = (db: Db) => rows(db, "SELECT owner FROM groups WHERE id = 'g'")[0]?.owner;
/** `{ user: role }` of group `g`. */
const rolesOf = (db: Db) =>
  Object.fromEntries(
    Object.entries(roles(db))
      .filter(([key]) => key.startsWith("g "))
      .map(([key, role]) => [key.slice(2), role]),
  );
/** Every row these commands may write. */
const contents = (db: Db) =>
  ["groups", "group_members", "channels", "invites", "users"].map((table) =>
    rows(db, `SELECT * FROM ${table}`),
  );

/** `act` is refused with a message that has `why` in it, and changed nothing. */
function expectRefused(b: MembershipApp, act: () => unknown, why: string | RegExp): void {
  const before = contents(b.db);
  expect(act).toThrow(OperatorRefusal);
  expect(act).toThrow(why);
  expect(contents(b.db)).toEqual(before);
}

describe("settle", () => {
  test("sets the field and the member's role, demotes every other holder, and says so", () => {
    const b = setup("others", ALICE, [
      [ALICE, "admin"],
      [BOB, "owner"],
      [CAROL, "owner"],
      [DAN, "member"],
      [REMOTE, "owner"],
      [GUEST, "owner", CREATED],
    ]);
    addGuest(b.db, "guest_a", "g");
    addGroup(b.db, "h", ALICE, [ALICE, "admin"], [BOB, "owner"], [DAN, "member"]);
    const before = rows(b.db, "SELECT * FROM group_members ORDER BY group_id, user");
    const updated = rows(b.db, "SELECT updated_at FROM groups WHERE id = 'g'")[0]?.updated_at;

    const { lines, log } = settle(b, DAN);
    expect(lines).toEqual([
      `g: the owner field names ${DAN} (was ${ALICE})`,
      `g: ${DAN} has role owner (was member)`,
      `g: ${BOB} is now admin (was owner)`,
      `g: ${CAROL} is now admin (was owner)`,
      `g: ${GUEST} is now guest (was owner)`,
      `g: ${REMOTE} is now admin (was owner)`,
    ]);
    expect(log).toEqual(lines.map((line) => `[server] operator: ${line}`));
    expect(ownerOf(b.db)).toBe(DAN);
    expect(rows(b.db, "SELECT updated_at FROM groups WHERE id = 'g'")[0]?.updated_at).not.toBe(
      updated,
    );
    const changed: Record<string, string> = {
      [BOB]: "admin",
      [CAROL]: "admin",
      [DAN]: "owner",
      [REMOTE]: "admin",
      [GUEST]: "guest",
    };
    expect(rolesOf(b.db)).toEqual({ [ALICE]: "admin", ...changed });
    // Only roles, their dates and the demotions' marks differ; group `h` in nothing.
    const after = rows(b.db, "SELECT * FROM group_members ORDER BY group_id, user");
    expect(after).toEqual(
      before.map((row) =>
        row.group_id === "h" || row.user === ALICE
          ? row
          : {
              ...row,
              role: changed[String(row.user)],
              entry_changed_at: expect.any(Number),
              owner_demotion: row.user === DAN ? null : "done",
            },
      ),
    );
    // Settled: it is not listed and cannot be settled again.
    expect(list(b).join("\n")).not.toContain("\ng ");
    expectRefused(b, () => settle(b, BOB), `not disputed: its owner is ${DAN}`);
  });

  test("with nobody holding role `owner`", () => {
    const b = setup("nobody", ALICE, [
      [ALICE, "member"],
      [BOB, "admin"],
    ]);
    expect(settle(b, BOB).lines).toEqual([
      `g: the owner field names ${BOB} (was ${ALICE})`,
      `g: ${BOB} has role owner (was admin)`,
    ]);
    expect(rolesOf(b.db)).toEqual({ [ALICE]: "member", [BOB]: "owner" });
    expect(marks(b.db)).toEqual({});
  });

  test("on the user in the field, on a holder of the role, and on a remote member", () => {
    const field = setup("field", ALICE, [
      [ALICE, "admin"],
      [BOB, "owner"],
    ]);
    expect(settle(field, ALICE).lines).toEqual([
      `g: the owner field names ${ALICE} (as before)`,
      `g: ${ALICE} has role owner (was admin)`,
      `g: ${BOB} is now admin (was owner)`,
    ]);
    expect(rolesOf(field.db)).toEqual({ [ALICE]: "owner", [BOB]: "admin" });

    const holder = setup("holder", ALICE, [[BOB, "owner"]]);
    expect(settle(holder, BOB).lines).toEqual([
      `g: the owner field names ${BOB} (was ${ALICE})`,
      `g: ${BOB} has role owner (as before)`,
    ]);
    expect([ownerOf(holder.db), rolesOf(holder.db)]).toEqual([BOB, { [BOB]: "owner" }]);

    const remote = setup("remote", ALICE, [[REMOTE, "member"]]);
    settle(remote, "rita@OTHER.test:443");
    expect([ownerOf(remote.db), rolesOf(remote.db)]).toEqual([REMOTE, { [REMOTE]: "owner" }]);
  });

  test("another spelling names the member stored in the canonical one", () => {
    const spelled = "carol@PROVIDERA.test";
    const b = setup("spelling", ALICE, [
      [spelled, "member"],
      [CAROL, "member"],
    ]);
    settle(b, spelled);
    expect(rolesOf(b.db)).toEqual({ [spelled]: "member", [CAROL]: "owner" });
  });

  test("the new owner's rights are the usual ones", async () => {
    const b = freshApp("rights");
    const owner = await registerUserWithKey(b.app, "alice");
    const bob = await registerUserWithKey(b.app, "bob");
    const { id } = await createGroup(b.app, owner, { name: "G" });
    b.db.sqlite.run("UPDATE group_members SET role = 'admin'");
    b.db.drizzle.run(
      `INSERT INTO group_members (group_id, user, role, joined_at) VALUES ('${id}', '${bob.actor}', 'owner', 1)`,
    );
    const transfer = (app: App) =>
      signedRequest(app, bob, "PATCH", `/api/groups/${id}/members/${ref(owner.actor)}`, {
        role: "owner",
      });
    expect((await transfer(b.app)).status).toBe(403);
    settle(b, bob.actor, id);
    expect((await transfer(b.app)).status).toBe(200);
  });

  test("a holder who cannot be told from a guest keeps the role, and each boot tries again", () => {
    const former = at("guest_a", "former.test");
    const b = setup("pending", ALICE, [
      [DAN, "member"],
      [BOB, "owner"],
      [former, "owner"],
    ]);
    // No stored guest is shown to have been created under the current DOMAIN.
    addGuest(b.db, "guest_a", "elsewhere");
    const { lines } = settle(b, DAN);
    expect(lines.slice(2)).toEqual([
      `g: ${BOB} is now admin (was owner)`,
      `g: ${former} keeps role owner for now: it has the handle of a guest account, and it cannot be told whether it is that guest (no stored guest is shown to have been created under ${DOMAIN}). Each boot tries again; the owner can remove it or change its role`,
    ]);
    expect(rolesOf(b.db)).toEqual({ [DAN]: "owner", [BOB]: "admin", [former]: "owner" });
    expect(marks(b.db)).toEqual({ [`g ${BOB}`]: "done", [`g ${former}`]: "due" });

    // A guest created here since shows it: the member is judged, and demoted.
    addGroup(b.db, "other", ALICE, [ALICE, "owner"], [at("guest_b"), "guest", CREATED]);
    addGuest(b.db, "guest_b", "other");
    boot(b.db, DOMAIN);
    expect(rolesOf(b.db)).toEqual({ [DAN]: "owner", [BOB]: "admin", [former]: "admin" });
  });

  test("a guest by the list is not said to be possibly none, when the DOMAIN is not shown", () => {
    const why = `no stored guest is shown to have been created under ${DOMAIN}`;
    const b = setup("pending-guest", ALICE, [
      [DAN, "member"],
      [GUEST, "owner"],
    ]);
    addGuest(b.db, "guest_a", "elsewhere");
    expect(list(b)).toContain(`  members with role owner: ${GUEST} (guest)`);
    expect(settle(b, DAN).lines.slice(2)).toEqual([
      `g: ${GUEST} keeps role owner for now: it is a guest account by this provider's present authority, but the data does not confirm that authority (${why}). Each boot tries again; the owner can remove it or change its role`,
    ]);
    expect(rolesOf(b.db)).toEqual({ [DAN]: "owner", [GUEST]: "owner" });
  });

  test("what it replaces is escaped", () => {
    const b = setup("escaped", "Ev\x1b[31m\nil", [[DAN, "r\x1b]0;x\x07\u202e"]]);
    expect(list(b)).toContain("  owner field: Ev\\u{1b}[31m\\u{a}il (not a member)");
    expect(settle(b, DAN).lines).toEqual([
      `g: the owner field names ${DAN} (was Ev\\u{1b}[31m\\u{a}il)`,
      `g: ${DAN} has role owner (was r\\u{1b}]0;x\\u{7}\\u{202e})`,
    ]);
  });

  test("a member due in another group is left to the boot", () => {
    const b = setup("elsewhere", ALICE, [[DAN, "member"]]);
    addGroup(b.db, "h", ALICE, [ALICE, "owner"], [BOB, "owner"]);
    b.db.sqlite.run("UPDATE group_members SET owner_demotion = 'due' WHERE user = ?", [BOB]);
    settle(b, DAN);
    expect(roles(b.db)[`h ${BOB}`]).toBe("owner");
    expect(marks(b.db)).toEqual({ [`h ${BOB}`]: "due" });
  });

  test("a mark on the one named does not outlast the settlement", () => {
    const b = setup("mark", ALICE, [[BOB, "owner"]]);
    b.db.sqlite.run("UPDATE group_members SET owner_demotion = 'due'");
    settle(b, BOB);
    expect(marks(b.db)).toEqual({});
  });

  test("other holders whose names are no actors are demoted too, with nothing to announce", () => {
    const b = setup("odd", ALICE, [
      [DAN, "member"],
      ["Evil\n[server] x", "owner"],
    ]);
    b.db.sqlite.run(
      "INSERT INTO group_members (group_id, user, role, joined_at) VALUES ('g', CAST(X'FF40' AS TEXT), 'owner', 1)",
    );
    const { lines } = settle(b, DAN);
    expect(lines[2]).toBe("g: Evil\\u{a}[server]\\u{20}x is now admin (was owner)");
    expect(rows(b.db, "SELECT 1 FROM group_members WHERE role = 'owner'")).toHaveLength(1);
    expect(rows(b.db, "SELECT 1 FROM group_members WHERE role = 'admin'")).toHaveLength(2);
  });

  test("is undone whole when a part of it fails", () => {
    const b = setup("rollback", ALICE, [
      [DAN, "member"],
      [BOB, "owner"],
    ]);
    b.db.sqlite.exec(
      "CREATE TRIGGER refuse BEFORE UPDATE OF role ON group_members WHEN NEW.role = 'admin' BEGIN SELECT RAISE(ABORT, 'no'); END",
    );
    const before = contents(b.db);
    expect(() => settle(b, DAN)).toThrow("no");
    expect(contents(b.db)).toEqual(before);
  });

  test("refuses whoever cannot be the owner, and changes nothing", () => {
    const former = at("guest_a", "former.test");
    const odd = "carol@Providera.TEST";
    const b = setup("refusals", ALICE, [
      [BOB, "owner"],
      [GUEST, "owner", CREATED],
      [former, "member"],
      [at("gone"), "member"],
      [odd, "member"],
    ]);
    addGuest(b.db, "guest_a", "g");
    expectRefused(b, () => settle(b, GUEST), `${GUEST} is a guest account`);
    // Even where the demotion's judgement would be that it is a remote namesake.
    expectRefused(b, () => settle(b, former), /has the handle of a guest account/);
    expectRefused(b, () => settle(b, at("gone")), /not an account that anyone can use/);
    expectRefused(b, () => settle(b, odd), `${odd} is not an account that anyone can use`);
    expectRefused(b, () => settle(b, DAN), `${DAN} is not a member of g`);
    // The field's user, who is no member; someone unknown; a bare handle.
    expectRefused(b, () => settle(b, ALICE), `${ALICE} is not a member of g`);
    expectRefused(b, () => settle(b, at("nobody")), /is not a member of g/);
    expectRefused(b, () => settle(b, "bob"), "bob is not a member of g");
    expectRefused(b, () => settle(b, "a\nb"), "a\\u{a}b is not a member of g");
    expectRefused(b, () => settle(b, BOB, "missing"), "there is no group missing");

    const alone = setup("odd-name", ALICE, [["Evil\nx", "owner"]]);
    expectRefused(alone, () => settle(alone, "Evil\nx"), /not an account that anyone can use/);
  });

  test("refuses a group that has its owner, other holders of the role or not", () => {
    const b = setup("settled", ALICE, [
      [ALICE, "owner"],
      [BOB, "owner"],
    ]);
    for (const act of [() => settle(b, BOB), () => settle(b, ALICE), () => add(b, DAN)]) {
      expectRefused(b, act, `the ownership of g is not disputed: its owner is ${ALICE}`);
    }
    expectRefused(b, () => remove(b), "not disputed");
  });
});

describe("list", () => {
  test("names every disputed group, its holders and who can be named", () => {
    const b = setup("list", ALICE, [
      [ALICE, "admin"],
      [BOB, "owner"],
      [GUEST, "owner", CREATED],
      [at("guest_a", "former.test"), "owner"],
      [REMOTE, "member"],
      [at("gone"), "owner"],
    ]);
    addGuest(b.db, "guest_a", "g");
    addGroup(b.db, "a-guests", ALICE, [GUEST, "guest"]);
    addGroup(b.db, "settled", ALICE, [ALICE, "owner"], [BOB, "owner"]);
    b.db.sqlite.run("UPDATE groups SET name = 'A\nB' WHERE id = 'g'");
    const before = contents(b.db);
    expect(list(b)).toEqual([
      "2 group(s) with a disputed ownership",
      'a-guests "G"',
      `  owner field: ${ALICE} (not a member)`,
      "  members with role owner: none",
      "  nobody can be named the owner, as no member has a full account: see groups add-member and groups remove",
      'g "A\\u{a}B"',
      `  owner field: ${ALICE} (a member with role admin)`,
      `  members with role owner: ${BOB}, ${at("gone")} (no usable account), guest_a@former.test (may be a guest), ${GUEST} (guest)`,
      `  can be named the owner: ${ALICE}, ${BOB}, ${REMOTE} (on another provider)`,
    ]);
    expect(contents(b.db)).toEqual(before);
  });

  test("escapes the names and the role of members", () => {
    const b = setup("list-escaped", "a\x1bb", [
      ["a\x1bb", "r\n\x1b"],
      ["Evil\n\x1b[2J", "owner"],
    ]);
    expect(list(b).slice(2, 4)).toEqual([
      "  owner field: a\\u{1b}b (a member with role r\\u{a}\\u{1b})",
      "  members with role owner: Evil\\u{a}\\u{1b}[2J (no usable account)",
    ]);
  });

  test("names at most 50 members who can be named, and says how many more there are", () => {
    const many = Array.from({ length: 52 }, (_, i): Row => [at(`user${i}`, "o.test"), "member"]);
    const b = setup("many", ALICE, many);
    const last = list(b).at(-1) ?? "";
    expect(last.match(/@o\.test/g)).toHaveLength(50);
    expect(last).toEndWith(", and 2 more");
  });

  test("says so when there is none", () => {
    const b = setup("none", ALICE, [[ALICE, "owner"]]);
    expect(list(b)).toEqual(["no group's ownership is disputed"]);
  });
});

describe("when no member has a full account", () => {
  const guestsOnly = (name: string, ...more: Row[]) => {
    const b = setup(name, GUEST, [[GUEST, "guest", CREATED], ...more]);
    addGuest(b.db, "guest_a", "g");
    return b;
  };

  test("the operator may add an account of this provider, and then name it", () => {
    const b = guestsOnly("add");
    expect(add(b, DAN)).toEqual({
      lines: [
        `g: ${DAN} was added with role member`,
        `still disputed; to settle it: groups settle g ${DAN}`,
      ],
      log: [`[server] operator: g: ${DAN} was added with role member`],
    });
    expect([ownerOf(b.db), rolesOf(b.db)]).toEqual([GUEST, { [GUEST]: "guest", [DAN]: "member" }]);
    // One is enough: from now on there is a member to name.
    expectRefused(b, () => add(b, BOB), `g has a member with a full account, ${DAN}`);
    settle(b, DAN);
    expect([ownerOf(b.db), rolesOf(b.db)]).toEqual([DAN, { [GUEST]: "guest", [DAN]: "owner" }]);
  });

  test("nobody but a full account here is added", () => {
    const b = guestsOnly("add-refusals");
    addGuest(b.db, "guest_b", null);
    expectRefused(b, () => add(b, REMOTE), `${REMOTE} is not an account of this provider`);
    expectRefused(b, () => add(b, "dan"), "dan is not an account of this provider");
    expectRefused(b, () => add(b, at("nobody")), `this provider has no account ${at("nobody")}`);
    expectRefused(b, () => add(b, at("guest_b")), `${at("guest_b")} is a guest account`);
    expectRefused(b, () => add(b, DAN, "missing"), "there is no group missing");
  });

  test("the operator may remove the group, once it is confirmed", () => {
    const b = guestsOnly("remove");
    b.db.sqlite.run("UPDATE groups SET name = 'Club one'");
    const before = contents(b.db);
    expect(remove(b, false)).toEqual({
      lines: [
        'nothing was removed; with --yes, this removes g "Club one" with 1 member(s), 0 channel(s) and their messages for good',
      ],
      log: [],
    });
    expect(contents(b.db)).toEqual(before);
    expect(remove(b)).toEqual({
      lines: ['removed g "Club one" with 1 member(s), 0 channel(s) and their messages'],
      log: [
        '[server] operator: removing g "Club one" with 1 member(s), 0 channel(s) and their messages',
      ],
    });
    expect(rows(b.db, "SELECT 1 FROM groups")).toEqual([]);
    expect(rows(b.db, "SELECT 1 FROM group_members")).toEqual([]);
    expectRefused(b, () => remove(b), "there is no group g");
  });

  test("neither while a member has one, here or on another provider", () => {
    for (const full of [BOB, REMOTE]) {
      const b = guestsOnly(`beside-${full === BOB ? "local" : "remote"}`, [full, "member"]);
      const why = `g has a member with a full account, ${full}`;
      expectRefused(b, () => add(b, DAN), why);
      expectRefused(b, () => remove(b), why);
      expectRefused(b, () => remove(b, false), why);
    }
  });

  test("a member who may or may not be a guest: one may be added, the group not removed", () => {
    const former = at("guest_a", "former.test");
    const b = guestsOnly("unclear", [former, "member"]);
    expectRefused(b, () => settle(b, former), /has the handle of a guest account/);
    expectRefused(b, () => remove(b), `${former} has the handle of a guest account`);
    add(b, DAN);
    settle(b, DAN);
    expect(ownerOf(b.db)).toBe(DAN);
  });
});

describe("in real time", () => {
  const wsBoot = ws.useWsBoot("forumall-ownership-settlement-");
  const clients: ws.WsClient[] = [];
  afterEach(() => {
    for (const c of clients.splice(0)) c.close();
  });

  async function connect(b: ws.Booted, signer: ws.Signer): Promise<ws.WsClient> {
    const client = await ws.connectAuthenticated(b, signer);
    clients.push(client);
    return client;
  }
  const runOn = (b: ws.Booted, command: OperatorCommand) =>
    runCommand({ config: b.config, db: b.db, hub: b.hub }, command, () => {});

  /** The next frames of `client` up to the answer to a ping sent now, as [type, data]. */
  async function received(client: ws.WsClient) {
    client.send({ id: "fence", type: "ping", data: {} });
    const frames: [string, unknown][] = [];
    for (;;) {
      const frame = await client.next();
      if (frame.correlationId === "fence") return frames;
      // The heartbeat is none of these events.
      if (frame.type !== "ping") frames.push([frame.type, frame.data]);
    }
  }
  const memberOf = (data: unknown) => {
    const { member } = data as { member: Member };
    return [member.user, member.role];
  };

  test("a settlement: `member.updated` for each changed member, the lists, and lost access ends", async () => {
    const b = wsBoot("settle");
    const alice = await ws.registerUserWithKey(b, "alice");
    const bob = await ws.registerUserWithKey(b, "bob");
    const dan = await ws.registerUserWithKey(b, "dan");
    const { groupId, channelId } = await ws.makeGroupChannel(b, alice);
    const channel = `/api/groups/${groupId}/channels/${channelId}`;
    const restricted = { permissions: { view: ["watcher"] } };
    expect((await ws.signedReq(b, alice, "PATCH", channel, restricted)).status).toBe(200);
    b.db.sqlite.run("UPDATE group_members SET role = 'watcher'");
    ws.addMember(b, groupId, bob, "owner");
    ws.addMember(b, groupId, dan, "member");
    const [aliceWs, bobWs, danWs] = [
      await connect(b, alice),
      await connect(b, bob),
      await connect(b, dan),
    ];
    await ws.subscribe(aliceWs, channelId);
    await ws.subscribe(bobWs, channelId);

    // Without the check at delivery, which would end bob's access too, but later.
    b.hub.setDeliveryGate(() => null);
    runOn(b, { command: "settle", groupId, user: dan.actor });

    const group = groupObjectUri(DOMAIN, groupId);
    const entry = (role: string) => ({
      groups: [{ group, role, updatedAt: expect.any(String) }],
      removed: [],
    });
    const seen = await received(aliceWs);
    expect(seen.map(([type, data]) => [type, ...memberOf(data)])).toEqual([
      ["member.updated", dan.actor, "owner"],
      ["member.updated", bob.actor, "admin"],
    ]);
    // bob lost the channel with role `owner`, before the events: only his own reach him.
    const bobSaw = await received(bobWs);
    expect(bobSaw.map(([type]) => type)).toEqual([
      "unsubscribed",
      "member.updated",
      "groups.updated",
    ]);
    expect(bobSaw[0]?.[1]).toEqual({ channels: [channelId], reason: "access_revoked" });
    expect(memberOf(bobSaw[1]?.[1])).toEqual([bob.actor, "admin"]);
    expect(bobSaw[2]?.[1]).toEqual(entry("admin"));
    const danSaw = await received(danWs);
    expect(danSaw.map(([type]) => type)).toEqual(["member.updated", "groups.updated"]);
    expect(memberOf(danSaw[0]?.[1])).toEqual([dan.actor, "owner"]);
    expect(danSaw[1]?.[1]).toEqual(entry("owner"));
  });

  test("one named who held the role already is not announced", async () => {
    const b = wsBoot("holder");
    const alice = await ws.registerUserWithKey(b, "alice");
    const { groupId } = await ws.makeGroupChannel(b, alice);
    b.db.sqlite.run("UPDATE groups SET owner = 'gone@providera.test'");
    const client = await connect(b, alice);
    runOn(b, { command: "settle", groupId, user: alice.actor });
    expect(await received(client)).toEqual([]);
  });

  test("an added member gets the group in its list; a removed group leaves it, and its channels end", async () => {
    const b = wsBoot("add-remove");
    const alice = await ws.registerUserWithKey(b, "alice");
    const dan = await ws.registerUserWithKey(b, "dan");
    const { groupId, channelId } = await ws.makeGroupChannel(b, alice);
    b.db.sqlite.run("UPDATE users SET guest = 1 WHERE handle = 'alice'");
    b.db.sqlite.run("UPDATE group_members SET role = 'guest'");
    const [aliceWs, danWs] = [await connect(b, alice), await connect(b, dan)];
    await ws.subscribe(aliceWs, channelId);
    const group = groupObjectUri(DOMAIN, groupId);

    runOn(b, { command: "remove", groupId, confirmed: false });
    expect(await received(aliceWs)).toEqual([]);
    runOn(b, { command: "add-member", groupId, user: dan.actor });
    expect(await received(danWs)).toEqual([
      [
        "groups.updated",
        { groups: [{ group, role: "member", updatedAt: expect.any(String) }], removed: [] },
      ],
    ]);

    b.db.sqlite.run("DELETE FROM group_members WHERE user = ?", [dan.actor]);
    runOn(b, { command: "remove", groupId, confirmed: true });
    expect(await received(aliceWs)).toEqual([
      ["groups.updated", { groups: [], removed: [group] }],
      ["unsubscribed", { channels: [channelId], reason: "access_revoked" }],
    ]);
  });
});
