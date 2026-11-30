/**
 * Read-only import setup envelope. Test/product metadata only: no receipt,
 * installation, start, trust, or readiness claim is produced here.
 */

function coreForLoaderKind(kind) {
  switch (kind) {
    case "fabric-loader": return "fabric";
    case "forge": return "forge";
    case "neoforge": return "neoforge";
    case "quilt-loader": return "quilt";
    default: return "vanilla";
  }
}

export function buildImportSetupEnvelope({
  plan,
  core = undefined,
  mcVersion = undefined,
  loader = undefined,
  loaderVersion = undefined,
  phase = "pre-commit",
  instanceId = undefined,
} = {}) {
  const planLoader = plan?.loader ?? {};
  const kind = loader !== undefined ? (loader || null) : (planLoader.kind ?? null);
  const version = loaderVersion !== undefined ? (loaderVersion || null) : (planLoader.version ?? null);
  const gameVersion = mcVersion || plan?.game?.minecraft || null;
  const selectedCore = core || (kind ? coreForLoaderKind(kind) : null);
  const fabric = kind === "fabric-loader" || selectedCore === "fabric";
  const targetKind = instanceId ? "existing-instance" : (phase === "pre-commit" ? "unknown-until-commit" : "fresh-instance");
  const required = ["CORE_RECEIPT_REQUIRED", "EULA_REQUIRED", "RUNTIME_NOT_STARTED"];
  const offlineState = !fabric ? "not-applicable" : targetKind === "fresh-instance" ? "needed" : "unobserved";
  return {
    schema: "mc001.import-setup-envelope/v1",
    phase,
    readOnly: true,
    selection: { core: selectedCore, mcVersion: gameVersion, loader: kind, loaderVersion: version },
    installation: {
      status: "receipt-state-unobserved",
      receiptPresent: null,
      receiptStateObserved: false,
      lastKnownReceiptPresent: null,
      noReceiptIssuedByImport: true,
      targetKind,
      installedBytesVerified: false,
    },
    fabricOfflineSetup: {
      applicable: fabric,
      state: offlineState,
      action: null, // diagnostic only: no offline installer action is exposed here
      requiresExplicitAuthorization: true,
    },
    inventory: {
      status: phase === "pre-commit" ? "plan-only" : "pending-operation",
      expected: "manifest-only",
      persisted: false,
      readOnly: true,
      managedComponent: false,
    },
    required,
    confirmations: [
      { code: "IMPORT_COMMIT", required: true, status: phase === "pre-commit" ? "pending" : "accepted" },
      { code: "CORE_RECEIPT_OR_OFFLINE_SETUP", requiredBeforeStart: true, status: targetKind === "fresh-instance" ? "required" : "unobserved" },
      { code: "EULA_CONSENT", requiredBeforeStart: true, status: "not-observed" },
      { code: "FABRIC_OFFLINE_SETUP", requiredBeforeStart: null, status: offlineState },
    ],
    claims: { receiptInstalled: null, receiptStateObserved: false, ready: false, started: false, signed: false, upstreamVerified: false },
    note: "import is selection/manifest only; receipt state is not observed by this route; no receipt/install/start/trust claim",
  };
}
