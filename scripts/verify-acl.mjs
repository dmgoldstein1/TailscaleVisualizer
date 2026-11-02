#!/usr/bin/env node
/**
 * Unit tests for the ACL-permitted-link expansion (server/acl.ts).
 * Run with: npx tsx scripts/verify-acl.mjs
 */
import { expandAclToLinks } from "../server/acl.ts";

const dev = (id, o = {}) => ({
  id,
  name: id,
  hostname: `${id}.ts.net`,
  clientVersion: "1.0",
  os: "Linux",
  machineKey: "m",
  nodeKey: "n",
  created: "",
  isExternal: false,
  updateAvailable: false,
  authorized: true,
  user: "",
  tailnetLockKey: "",
  tailnetLockError: "",
  enabledServices: [],
  advertiseExitNode: false,
  advertiseRoutes: [],
  blocksIncomingConnections: false,
  ...o,
});

let fails = 0;
const eq = (name, got, want) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  const ok = a === b;
  if (!ok) fails++;
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : `\n  got:      ${a}\n  expected: ${b}`);
};
const pairs = (r) => r.links.map((l) => `${l.fromTailscaleId}>${l.toTailscaleId}`).sort();

// full mesh minus self-links, with rule provenance
{
  const ds = [dev("a"), dev("b"), dev("c")];
  const r = expandAclToLinks({ acls: [{ action: "accept", src: ["*"], dst: ["*:*"] }] }, ds);
  eq("full mesh", pairs(r), ["a>b", "a>c", "b>a", "b>c", "c>a", "c>b"]);
  eq("provenance + wildcard ports", [r.links[0].via, r.links[0].ports, r.links[0].proto, r.warnings], ["acls[0]", "*", "*", []]);
}
// legacy JSON users/ports form (no `dst` key)
{
  const r = expandAclToLinks(
    { acls: [{ users: ["a@x.com"], ports: ["*:*"] }] },
    [dev("a", { user: "a@x.com" }), dev("b", { user: "b@x.com" })],
  );
  eq("legacy users/ports", pairs(r), ["a>b"]);
}
// groups + tags + port extraction
{
  const ds = [dev("web", { user: "w@x.com", tags: ["tag:server"] }), dev("db", { user: "d@x.com", tags: ["tag:db"] }), dev("lap", { user: "l@x.com" })];
  const r = expandAclToLinks(
    { groups: { "group:eng": ["l@x.com"] }, acls: [{ action: "accept", src: ["group:eng"], dst: ["tag:server:443"] }] },
    ds,
  );
  eq("group->tag with port", r.links.map((l) => [l.fromTailscaleId, l.toTailscaleId, l.ports, l.via]), [["lap", "web", "443", "acls[0]"]]);
}
// CIDR + hosts alias
{
  const ds = [dev("a", { addresses: ["100.64.0.5"] }), dev("b", { addresses: ["100.64.0.9"] })];
  const r = expandAclToLinks(
    { hosts: { db: "100.64.0.9" }, acls: [{ action: "accept", src: ["100.64.0.0/24"], dst: ["db:5432"] }] },
    ds,
  );
  eq("cidr->host alias", pairs(r), ["a>b"]);
  eq("cidr ports", r.links[0].ports, "5432");
}
// unresolvable selectors warn; internet is silently skipped
{
  const ds = [dev("a"), dev("b")];
  const r = expandAclToLinks(
    {
      acls: [
        { action: "accept", src: ["autogroup:admin"], dst: ["*:*"] },
        { action: "accept", src: ["*"], dst: ["autogroup:internet:443"] },
      ],
    },
    ds,
  );
  eq("admin unresolvable, internet silent", pairs(r), []);
  eq("single admin warning", r.warnings.length, 1);
}
// grants: network ip entries map, caps-only skipped
{
  const ds = [dev("a"), dev("b")];
  const r = expandAclToLinks(
    {
      grants: [
        { src: ["autogroup:member"], dst: ["b"], ip: ["tcp:8443"] },
        { src: ["autogroup:member"], dst: ["b"], caps: ["x/y:read"] },
      ],
    },
    ds,
  );
  eq("grants ip vs caps", pairs(r), ["a>b"]);
  eq("grants via/ports", [r.links[0].via, r.links[0].ports, r.links[0].proto], ["grants[0]", "8443", "tcp"]);
}
// dedupe across overlapping rules; no self-links
{
  const ds = [dev("a"), dev("b")];
  // Same pair via two rules keeps both provenances (the UI aggregates
  // per pair downstream). Self-links never appear.
  const r = expandAclToLinks(
    {
      acls: [
        { action: "accept", src: ["*"], dst: ["*:*"] },
        { action: "accept", src: ["a"], dst: ["b:22"] },
      ],
    },
    [dev("a"), dev("b")],
  );
  eq("provenance kept, self dropped", r.links.map((l) => `${l.fromTailscaleId}>${l.toTailscaleId} ${l.via} ${l.ports}`).sort(), [
    "a>b acls[0] *",
    "a>b acls[1] 22",
    "b>a acls[0] *",
  ]);
}
// deny action, empty policy, null policy
{
  const r = expandAclToLinks({ acls: [{ action: "deny", src: ["*"], dst: ["*:*"] }] }, [dev("a"), dev("b")]);
  eq("deny ignored", [pairs(r), r.warnings], [[], []]);
  const r2 = expandAclToLinks({}, [dev("a")]);
  eq("empty policy", [pairs(r2), r2.warnings], [[], []]);
  const r3 = expandAclToLinks(null, [dev("a")]);
  eq("null policy safe", [pairs(r3), r3.warnings], [[], []]);
}

// ssh section: who may SSH where, as which local users
{
  const ds = [dev("a", { user: "a@x.com" }), dev("b", { tags: ["tag:server"] })];
  const r = expandAclToLinks(
    { ssh: [{ action: "accept", src: ["a@x.com"], dst: ["tag:server"], users: ["root", "ubuntu"] }] },
    ds,
  );
  eq("ssh links", r.links.map((l) => [l.fromTailscaleId, l.toTailscaleId, l.via, l.proto, l.detail]), [
    ["a", "b", "ssh[0]", "ssh", "as root, ubuntu"],
  ]);
}
// proto preserved on acls rules
{
  const ds = [dev("a"), dev("b")];
  const r = expandAclToLinks(
    { acls: [{ action: "accept", src: ["*"], dst: ["*:53"], proto: "udp" }] },
    ds,
  );
  eq("acls proto normalized", [r.links[0].proto, r.links[0].ports], ["udp".toLowerCase(), "53"]);
  eq("acls proto+ports pair count", pairs(r).length, 2);
}
// grants with bare "*" ip are unrestricted, not caps-only:
// the whole grant used to be silently dropped.
{
  const ds = [dev("a", { tags: ["tag:x"] }), dev("b", { tags: ["tag:y"] })];
  const r = expandAclToLinks({ grants: [{ src: ["tag:x"], dst: ["tag:y"], ip: ["*"] }] }, ds);
  eq("bare * grant expands", pairs(r), ["a>b"]);
  eq("bare * grant is unrestricted", [r.links[0].via, r.links[0].ports, r.links[0].proto, r.warnings], ["grants[0]", "*", "*", []]);
}
// bare protocol names in grants mean all of that protocol's ports
{
  const ds = [dev("a"), dev("b")];
  const r = expandAclToLinks({ grants: [{ src: ["*"], dst: ["b"], ip: ["tcp"] }] }, ds);
  eq("bare proto grant", [r.links[0].proto, r.links[0].ports], ["tcp", "*"]);
}
// declared-but-unused tags are known-empty: no links, no warnings.
// Undeclared tags still warn so typos stay visible.
{
  const ds = [dev("a", { tags: ["tag:used"] })];
  const policy = {
    tagOwners: { "tag:used": ["admin@x.com"], "tag:idle": ["admin@x.com"] },
    acls: [{ action: "accept", src: ["tag:used"], dst: ["tag:idle:*", "tag:typo:*"] }],
  };
  const r = expandAclToLinks(policy, ds);
  eq("unused tag expands to nothing", pairs(r), []);
  eq("only the undeclared tag warns", r.warnings, [
    'acls[0]: cannot expand destination "tag:typo"; matching links may be missing.',
  ]);
  eq("tagLinks name the empty tag", r.tagLinks.map((l) => `${l.fromTag}>${l.toTag} ${l.via} ${l.ports}`), [
    "tag:used>tag:idle acls[0] *",
  ]);
  eq("typo tag appears in no tagLink", r.tagLinks.some((l) => l.fromTag === "tag:typo" || l.toTag === "tag:typo"), false);
}

if (fails > 0) {
  console.log(`${fails} FAILURE(S)`);
  process.exit(1);
}
console.log("ALL ACL EXPANSION TESTS PASS");
