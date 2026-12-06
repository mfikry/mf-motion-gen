import assert from "node:assert/strict";
import test from "node:test";
import {
  isPinnedIpMatched,
  isPublicGlobalIp,
  isPublicGlobalIpv4,
  isPublicGlobalIpv6,
  resolveAndPinPublicHost,
} from "../../dist/main/security/pinnedDnsResolver.js";

test("isPublicGlobalIpv4 & isPublicGlobalIpv6 reject every IANA reserved/SSRF range and accept public unicast IPs", () => {
  const blockedV4 = [
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "192.0.2.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
  ];
  for (const ip of blockedV4) {
    assert.equal(isPublicGlobalIpv4(ip).public, false, `Expected non-public IPv4: ${ip}`);
    assert.equal(isPublicGlobalIp(ip).public, false, `Expected non-public IP: ${ip}`);
  }

  for (const okV4 of ["93.184.216.34", "1.1.1.1", "8.8.8.8", "142.250.190.46"]) {
    assert.equal(isPublicGlobalIpv4(okV4).public, true, `Expected public IPv4: ${okV4}`);
  }

  const blockedV6 = [
    "::",
    "::1",
    "fd00:ec2::254",
    "fc00::1",
    "fe80::1",
    "fe80::1ff:fe23:4567:890a%eth0",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.5",
    "64:ff9b::127.0.0.1",
    "2001:db8::1",
    "2001::1",
    "ff02::1",
  ];
  for (const ip of blockedV6) {
    assert.equal(isPublicGlobalIpv6(ip).public, false, `Expected non-public IPv6: ${ip}`);
  }

  for (const okV6 of ["2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:82f::200e"]) {
    assert.equal(isPublicGlobalIpv6(okV6).public, true, `Expected public IPv6: ${okV6}`);
  }
});

test("resolveAndPinPublicHost performs single DNS lookup, blocks dual-stack rebinding, and satisfies Node 24 all:true lookupFn", async () => {
  // Dual-stack response containing 1 public IP + 1 private IP must fail closed
  const dualRes = await resolveAndPinPublicHost("rebind.example", {
    dnsLookupAll: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ],
  });
  assert.equal(dualRes.ok, false);
  if (!dualRes.ok) {
    assert.equal(dualRes.code, "ERR_EGRESS_PRIVATE_IP");
  }

  // IPv4-mapped IPv6 metadata address must fail closed
  const mappedMeta = await resolveAndPinPublicHost("meta6.example", {
    dnsLookupAll: async () => [{ address: "::ffff:169.254.169.254", family: 6 }],
  });
  assert.equal(mappedMeta.ok, false);

  // Clean public host lookup occurs ONCE; lookupFn serves { all: true } (array) & scalar cleanly without second OS query
  let osCalls = 0;
  const okRes = await resolveAndPinPublicHost("fonts.googleapis.com", {
    dnsLookupAll: async () => {
      osCalls += 1;
      return [
        { address: "142.250.190.10", family: 4 },
        { address: "2607:f8b0:4005:80b::200a", family: 6 },
      ];
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(osCalls, 1);

  if (okRes.ok) {
    // { all: true } contract required by Node 24 net.Socket autoSelectFamily
    await new Promise((resolve, reject) => {
      okRes.lookupFn("fonts.googleapis.com", { all: true }, (err, addrs) => {
        if (err) return reject(err);
        assert.ok(Array.isArray(addrs));
        assert.equal(addrs.length, 2);
        assert.equal(addrs[0].address, "142.250.190.10");
        assert.equal(addrs[1].family, 6);
        resolve();
      });
    });

    // Scalar fallback & host mismatch check
    await new Promise((resolve, reject) => {
      okRes.lookupFn("fonts.googleapis.com", { family: 4 }, (err, addr, fam) => {
        if (err) return reject(err);
        assert.equal(addr, "142.250.190.10");
        assert.equal(fam, 4);
        resolve();
      });
    });

    await new Promise((resolve) => {
      okRes.lookupFn("evil-mismatch.example", { all: true }, (err) => {
        assert.ok(err);
        assert.equal(err.code, "ERR_EGRESS_DNS_PIN_MISMATCH");
        resolve();
      });
    });

    assert.equal(isPinnedIpMatched("142.250.190.10", okRes.addresses), true);
    assert.equal(isPinnedIpMatched("::ffff:142.250.190.10", okRes.addresses), true);
    assert.equal(isPinnedIpMatched("127.0.0.1", okRes.addresses), false);
    assert.equal(osCalls, 1);
  }
});
