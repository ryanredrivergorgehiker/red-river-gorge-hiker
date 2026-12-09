import { createHash } from "node:crypto";

export const OWNER_LOCAL_METHOD = "owner_local_core";
export const OWNER_LOCAL_RELEASE = "owner-private-ky-dgi-hillshade-327494e623611e18";
export const OWNER_LOCAL_INDEX_SHA = "92a66771721805e3b45bfb9ac41d4a8f11dca4829a75a44f788bacd441fe5597";
const CORE = "gorge-core";
const MAX_GRANT_MS = 60_000;
const sha256Pattern = /^[a-f0-9]{64}$/;

function rejected() {
  return { authorized: false, reason: "package_not_found", requiredEntitlement: null, package: null, delivery: null };
}

function approvedObject(data, evaluation) {
  const bytes = evaluation.indexData;
  if (typeof bytes !== "string" || Buffer.byteLength(bytes) > 1_048_576 ||
      createHash("sha256").update(bytes).digest("hex") !== OWNER_LOCAL_INDEX_SHA) return null;
  const index = JSON.parse(bytes);
  if (index.release !== OWNER_LOCAL_RELEASE || index.group !== "core" || index.packageID !== CORE ||
      !Array.isArray(index.parts) || index.parts.length !== 34) return null;
  const expectedObjects = [{
    packageID: CORE, sha256: OWNER_LOCAL_INDEX_SHA, version: OWNER_LOCAL_RELEASE, byteCount: Buffer.byteLength(bytes),
  }, ...index.parts];
  const packages = evaluation.packages ?? {};
  if (Object.keys(packages).length !== expectedObjects.length) return null;
  const completeRegistration = expectedObjects.every(expected => {
    if (!Object.hasOwn(packages, expected.packageID)) return false;
    const manifest = packages[expected.packageID]?.offlineManifest;
    return manifest && Array.isArray(manifest.sources) && manifest.sources.length > 0 &&
      manifest.packageID === expected.packageID && manifest.sha256 === expected.sha256 &&
      manifest.version === expected.version && manifest.byteCount === expected.byteCount;
  });
  if (!completeRegistration) return null;
  const expected = expectedObjects.find(object => object.packageID === data.packageId);
  if (!expected || expected.sha256 !== data.expectedSHA256) return null;
  const manifest = packages[expected.packageID].offlineManifest;
  return {
    active: true, deliveryState: "ready", requiredEntitlement: "base", packageType: "offline_base",
    version: expected.version, sha256: expected.sha256, byteCount: expected.byteCount, offlineManifest: manifest,
  };
}

export async function authorizeOwnerLocalCore({
  data, uid, token, verifyIDToken, loadEvaluation, authorize, projectID, now = Date.now, audit,
}) {
  function finish(result) {
    audit?.({ method: OWNER_LOCAL_METHOD, release: OWNER_LOCAL_RELEASE,
      objectKind: data.packageId === CORE ? "index" : "part",
      outcome: result.delivery?.ready === true ? "granted" : "denied" });
    return result;
  }

  if (projectID !== "rrgh-nonproduction" || data.deliveryMethod !== OWNER_LOCAL_METHOD ||
      data.release !== OWNER_LOCAL_RELEASE || data.indexSHA256 !== OWNER_LOCAL_INDEX_SHA ||
      typeof data.expectedSHA256 !== "string" || !sha256Pattern.test(data.expectedSHA256) || !uid || !token) {
    return finish(rejected());
  }

  let claims;
  try {
    claims = await verifyIDToken(token, true);
  } catch {
    return finish(rejected());
  }
  if (claims?.uid !== uid || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= now()) {
    return finish(rejected());
  }

  const evaluation = await loadEvaluation(OWNER_LOCAL_INDEX_SHA);
  if (evaluation?.enabled !== true || evaluation.ownerUID !== uid ||
      !Number.isSafeInteger(evaluation.expiresAtMs) || evaluation.expiresAtMs <= now()) {
    return finish(rejected());
  }
  const object = approvedObject(data, evaluation);
  if (!object) return finish(rejected());

  return finish(await authorize({
    loadPackage: async () => ({ exists: true, data: () => object }),
    createDelivery: () => {
      const current = now();
      const expiry = Math.min(current + MAX_GRANT_MS, claims.exp * 1000, evaluation.expiresAtMs);
      const validForMilliseconds = expiry - current;
      if (!Number.isSafeInteger(validForMilliseconds) || validForMilliseconds <= 0) {
        return { ready: false, reason: "delivery_capability_expired" };
      }
      return {
        ready: true, reason: null, method: OWNER_LOCAL_METHOD, expiresAt: new Date(expiry).toISOString(),
        validForMilliseconds,
        ownerLocalCore: { ownerUID: uid, release: OWNER_LOCAL_RELEASE, indexSHA256: OWNER_LOCAL_INDEX_SHA },
      };
    },
  }));
}
