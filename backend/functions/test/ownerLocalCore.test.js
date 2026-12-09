import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { authorizeProtectedPackageForUid } from "../src/store.js";
import {
  authorizeOwnerLocalCore, OWNER_LOCAL_INDEX_SHA, OWNER_LOCAL_METHOD, OWNER_LOCAL_RELEASE,
} from "../src/ownerLocalCore.js";

const owner = "synthetic-local-fixture-owner";
const t = Date.parse("2026-12-09T18:20:00Z");
const fixture = process.env.RRGH_OWNER_LOCAL_FIXTURE;
if (fixture) {
  registerOwnerLocalTests(fixture);
} else {
  test("owner-local Core regional qualification", { skip: "Set RRGH_OWNER_LOCAL_FIXTURE to the preserved private fixture." }, () => {});
}

function registerOwnerLocalTests(fixture) {
  const indexData = readFileSync(join(fixture, "Owner-Supplied-Objects", OWNER_LOCAL_INDEX_SHA + ".index"), "utf8");
  const indexManifest = JSON.parse(readFileSync(join(fixture, "Fixture-Index-Authorization.json")));
  const index = JSON.parse(indexData);
  const storedPackages = { "gorge-core": { offlineManifest: indexManifest } };
  for (const part of index.parts) {
    storedPackages[part.packageID] = { offlineManifest: {
      packageID: part.packageID, sha256: part.sha256, byteCount: part.byteCount, version: part.version,
      sources: indexManifest.sources,
    } };
  }

  function database({ accountStatus = "active", base = "active", hosted = null } = {}) {
    const reads = [];
    const records = new Map([
      ["accounts/" + owner, { status: accountStatus }],
      ["accounts/" + owner + "/entitlements/base", { state: base }],
      ["packageCatalog/gorge-core", hosted],
    ]);
    function ref(...segments) {
      return {
        collection: id => ref(...segments, id),
        doc: id => ref(...segments, id),
        get: async () => {
          const path = segments.join("/");
          reads.push(path);
          const item = records.get(path);
          return { exists: Boolean(item), data: () => item };
        },
        set: () => assert.fail("fixture authorization must never write"),
      };
    }
    return { db: ref(), reads };
  }

  function request(overrides = {}) {
    const { db, reads } = database(overrides);
    const data = {
      deliveryMethod: OWNER_LOCAL_METHOD, release: OWNER_LOCAL_RELEASE, indexSHA256: OWNER_LOCAL_INDEX_SHA,
      packageId: "gorge-core", expectedSHA256: OWNER_LOCAL_INDEX_SHA, ...overrides.data,
    };
    const evaluation = {
      ownerUID: owner, enabled: true, indexData, packages: storedPackages, expiresAtMs: t + 600_000,
      ...overrides.evaluation,
    };
    const events = [];
    let verificationCount = 0;
    let evaluationReads = 0;
    const input = {
      data, uid: owner, token: "synthetic-firebase-token", projectID: "rrgh-nonproduction",
      now: () => t,
      verifyIDToken: async (token, checkRevoked) => {
        assert.equal(token, "synthetic-firebase-token");
        assert.equal(checkRevoked, true);
        verificationCount++;
        if (overrides.revoked) throw Error("synthetic revoked session");
        return { uid: owner, exp: (t + 360_000) / 1000, ...overrides.tokenClaims };
      },
      loadEvaluation: async sha => {
        assert.equal(sha, OWNER_LOCAL_INDEX_SHA);
        evaluationReads++;
        return evaluation;
      },
      authorize: options => authorizeProtectedPackageForUid(db, owner, data.packageId, options),
      audit: entry => events.push(entry),
      ...overrides.fields,
    };
    return {
      run: () => authorizeOwnerLocalCore(input),
      counts: () => [verificationCount, evaluationReads],
      reads,
      events,
    };
  }

  test("uses existing Base check and grants only the exact index and each of its 34 parts", async () => {
    const root = request();
    const grant = await root.run();
    assert.equal(grant.authorized, true);
    assert.equal(grant.packageId, undefined);
    assert.equal(grant.package.sha256, OWNER_LOCAL_INDEX_SHA);
    assert.deepEqual(grant.delivery, {
      ready: true, reason: null, method: OWNER_LOCAL_METHOD,
      expiresAt: new Date(t + 60_000).toISOString(),
      validForMilliseconds: 60_000,
      ownerLocalCore: { ownerUID: owner, release: OWNER_LOCAL_RELEASE, indexSHA256: OWNER_LOCAL_INDEX_SHA },
    });
    assert.deepEqual(root.counts(), [1, 1]);
    assert.ok(root.reads.includes("accounts/" + owner + "/entitlements/base"));
    assert.ok(root.reads.every(path => !path.startsWith("packageCatalog/")));
    assert.deepEqual(root.events, [{ method: OWNER_LOCAL_METHOD, release: OWNER_LOCAL_RELEASE,
      objectKind: "index", outcome: "granted" }]);
    const grants = { "gorge-core": grant };
    for (const part of index.parts) {
      const candidate = await request({ data: { packageId: part.packageID, expectedSHA256: part.sha256 } }).run();
      assert.equal(candidate.delivery.ready, true);
      assert.equal(candidate.package.sha256, part.sha256);
      assert.equal(candidate.package.version, part.version);
      assert.equal(candidate.package.byteCount, part.byteCount);
      grants[part.packageID] = candidate;
    }
    if (process.env.RRGH_OWNER_LOCAL_CONTRACT_OUTPUT) {
      writeFileSync(process.env.RRGH_OWNER_LOCAL_CONTRACT_OUTPUT,
        JSON.stringify({ result: grant }), { mode: 0o600 });
    }
  });

  test("scope failures and revoked or stale Firebase sessions expose no package metadata", async () => {
    for (const overrides of [
      { fields: { projectID: "rrgh-production" } },
      { fields: { token: null } },
      { revoked: true },
      { tokenClaims: { uid: "other-synthetic-account" } },
      { tokenClaims: { exp: t / 1000 } },
      { data: { indexSHA256: "0".repeat(64) } },
      { data: { release: "another-release" } },
      { data: { deliveryMethod: "file" } },
      { evaluation: { ownerUID: "other-synthetic-account" } },
      { evaluation: { enabled: false } },
      { evaluation: { expiresAtMs: t - 1 } },
    ]) {
      const candidate = request(overrides);
      const result = await candidate.run();
      assert.equal(result.authorized, false, JSON.stringify(overrides));
      assert.equal(result.package, null);
      assert.equal(result.delivery, null);
      assert.deepEqual(candidate.reads, []);
    }
  });

  test("wrong object, digest, registration and index bytes fail closed", async () => {
    const part = index.parts[0];
    for (const overrides of [
      { data: { packageId: "route-rte-0001" } },
      { data: { packageId: "gorge-aerial-leaf-on" } },
      { data: { packageId: part.packageID, expectedSHA256: OWNER_LOCAL_INDEX_SHA } },
      { evaluation: { indexData: indexData + " " } },
      { evaluation: { packages: { "gorge-core": storedPackages["gorge-core"] } } },
      // Another registered object changing invalidates even a final index grant.
      { evaluation: { packages: { ...storedPackages, [part.packageID]: {
        offlineManifest: { ...storedPackages[part.packageID].offlineManifest, sha256: "0".repeat(64) },
      } } } },
    ]) {
      const result = await request(overrides).run();
      assert.equal(result.authorized, false);
      assert.equal(result.package, null);
    }
  });

  test("uses current account status and Base entitlement on every reauthorization", async () => {
    const first = await request().run();
    assert.equal(first.authorized, true);
    for (const [overrides, reason] of [
      [{ accountStatus: "deletion_pending" }, "account_not_active"],
      [{ base: "revoked" }, "not_entitled"],
    ]) {
      const result = await request(overrides).run();
      assert.equal(result.authorized, false);
      assert.equal(result.reason, reason);
    }
    assert.equal((await request({ evaluation: { enabled: false } }).run()).authorized, false);
  });

  test("grant expires at the earliest session, evaluation or capability deadline", async () => {
    const shortUID = await request({ tokenClaims: { exp: t / 1000 + 7 } }).run();
    assert.equal(shortUID.delivery.expiresAt, new Date(t + 7000).toISOString());
    assert.equal(shortUID.delivery.validForMilliseconds, 7_000);
    const shortEvaluation = await request({ evaluation: { expiresAtMs: t + 1000 } }).run();
    assert.equal(shortEvaluation.delivery.expiresAt, new Date(t + 1000).toISOString());
    assert.equal(shortEvaluation.delivery.validForMilliseconds, 1_000);
  });

  test("does not return a lifetime if eligibility expires before delivery is minted", async () => {
    let reads = 0;
    const result = await request({
      evaluation: { expiresAtMs: t + 10 },
      fields: { now: () => ++reads < 3 ? t : t + 10 },
    }).run();
    assert.deepEqual(result.delivery, { ready: false, reason: "delivery_capability_expired" });
  });

  test("the ordinary authorize path still uses hosted catalog and HTTPS capability unchanged", async () => {
    const catalog = {
      active: true, deliveryState: "ready", requiredEntitlement: "base",
      packageType: "offline_base", version: "hosted-existing", sha256: "a".repeat(64), byteCount: 1024,
    };
    const { db, reads } = database({ hosted: catalog });
    const delivery = { ready: true, method: "capability_https", httpMethod: "GET",
      url: "https://fixture.invalid/package", authorizationScheme: "Bearer", authorizationToken: "synthetic" };
    const result = await authorizeProtectedPackageForUid(db, owner, "gorge-core", {
      createDelivery: async ({ packageId, packageData }) => {
        assert.equal(packageId, "gorge-core");
        assert.equal(packageData, catalog);
        return delivery;
      },
    });
    assert.deepEqual(result.delivery, delivery);
    assert.equal(reads[0], "packageCatalog/gorge-core");
    assert.equal(result.package.version, "hosted-existing");
  });
}
