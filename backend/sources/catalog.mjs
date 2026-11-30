/**
 * Source catalog for MC-001.
 *
 * Every upstream we allow must be listed here with its official endpoint,
 * license/terms, download hosts and hash capability. The downloader refuses
 * hosts that are not reachable from an enabled source (see http.mjs).
 *
 * References/evidence: docs/SOURCES_LICENSES.md (2026-11-17 probe).
 */

export const USER_AGENT = "MC-ServerTools/0.1.0 (local project; sources module)";

export const SOURCE_CATALOG = Object.freeze({
  mojang: {
    id: "mojang",
    name: "Minecraft (Mojang)",
    kinds: ["vanilla"],
    trust: "official",
    official: true,
    license: {
      spdx: "LicenseRef-Minecraft-EULA",
      name: "Minecraft End User License Agreement",
      url: "https://www.minecraft.net/en-us/eula",
      redistribution: "restricted",
      notes: "Only download from Mojang; no redistribution of game files. EULA must be accepted by the user before launch.",
    },
    hosts: ["launchermeta.mojang.com", "piston-meta.mojang.com", "piston-data.mojang.com"],
    endpoints: {
      versionManifest: "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json",
    },
    hashAlgos: ["sha1"],
    userAgentRequired: false,
    rateLimit: null,
    verifiedAt: "2026-11-17",
    status: "verified",
  },

  paper: {
    id: "paper",
    name: "PaperMC (Paper)",
    kinds: ["paper"],
    trust: "official",
    official: true,
    license: {
      spdx: "GPL-3.0-only",
      name: "Paper inherits GPL-3.0 from upstream (some authors MIT)",
      url: "https://github.com/PaperMC/Paper/blob/main/LICENSE.md",
      redistribution: "restricted",
      notes: "GPL-3.0; distribute binaries/derivatives under GPL terms and keep NOTICE.",
    },
    hosts: ["fill.papermc.io", "fill-data.papermc.io"],
    endpoints: {
      // v2 api.papermc.io is sunset (410); use fill v3.
      projects: "https://fill.papermc.io/v3/projects",
    },
    hashAlgos: ["sha256"],
    userAgentRequired: true,
    rateLimit: null,
    verifiedAt: "2026-11-17",
    status: "verified",
  },

  folia: {
    id: "folia",
    name: "PaperMC (Folia)",
    kinds: ["folia"],
    trust: "official",
    official: true,
    license: {
      spdx: "GPL-3.0-only",
      name: "Folia repo is GPL-3.0 (inherits Paper/Spigot upstream)",
      url: "https://github.com/PaperMC/Folia",
      redistribution: "restricted",
      notes: "Binary inherits Paper/Spigot/Bukkit terms; do not redistribute until reviewed.",
    },
    hosts: ["fill.papermc.io", "fill-data.papermc.io"],
    endpoints: { projects: "https://fill.papermc.io/v3/projects" },
    hashAlgos: ["sha256"],
    userAgentRequired: true,
    rateLimit: null,
    verifiedAt: "2026-11-17",
    status: "partial",
    warnings: ["folia-region-threading", "plugin-compat-unverified", "no-tps-parity-with-paper"],
  },

  purpur: {
    id: "purpur",
    name: "PurpurMC (Purpur)",
    kinds: ["purpur"],
    trust: "official",
    official: true,
    license: {
      spdx: "MIT (repo); binary inherits upstream terms",
      name: "Purpur repository MIT; upstream Paper/Spigot/Bukkit/Mojang code applies to binaries",
      url: "https://github.com/PurpurMC/Purpur/blob/ver/26.3/LICENSE",
      redistribution: "restricted",
      notes: "Do not redistribute binaries until upstream terms/NOTICE are reviewed; download from official API per need. Upstream publishes MD5 only.",
    },
    hosts: ["api.purpurmc.org"],
    endpoints: { projects: "https://api.purpurmc.org/v2/purpur" },
    hashAlgos: ["md5"],
    userAgentRequired: false,
    rateLimit: null,
    verifiedAt: "2026-11-17",
    status: "verified",
    warnings: ["upstream-md5-only"],
  },

  fabric: {
    id: "fabric",
    name: "FabricMC",
    kinds: ["fabric"],
    trust: "official",
    official: true,
    license: {
      spdx: "Apache-2.0",
      name: "Apache License 2.0 (fabric-loader)",
      url: "https://github.com/FabricMC/fabric-loader/blob/master/LICENSE",
      redistribution: "allowed",
      notes: "Loader/installer Apache-2.0. Generated server launcher has no upstream checksum (TOFU).",
    },
    hosts: ["meta.fabricmc.net", "maven.fabricmc.net"],
    endpoints: {
      meta: "https://meta.fabricmc.net/v2",
      maven: "https://maven.fabricmc.net",
    },
    hashAlgos: ["sha1"],
    userAgentRequired: false,
    rateLimit: null,
    verifiedAt: "2026-11-17",
    status: "partial",
    warnings: ["generated-launcher-no-hash"],
  },

  forge: {
    id: "forge",
    name: "MinecraftForge",
    kinds: ["forge"],
    trust: "official",
    official: true,
    license: {
      spdx: "LGPL-2.1-only",
      name: "GNU Lesser General Public License 2.1",
      url: "https://github.com/MinecraftForge/MinecraftForge/blob/1.20.x/LICENSE.txt",
      redistribution: "restricted",
    },
    hosts: ["files.minecraftforge.net", "maven.minecraftforge.net"],
    endpoints: {
      promotions: "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json",
      maven: "https://maven.minecraftforge.net",
    },
    hashAlgos: ["sha1"],
    userAgentRequired: false,
    rateLimit: null,
    verifiedAt: "2026-11-17",
    status: "metadata-verified",
    warnings: ["installer-not-run"],
  },

  neoforge: {
    id: "neoforge",
    name: "NeoForge",
    kinds: ["neoforge"],
    trust: "official",
    official: true,
    license: {
      spdx: "LGPL-2.1-only",
      name: "GNU Lesser General Public License 2.1",
      url: "https://github.com/neoforged/NeoForge/blob/1.21.x/LICENSE.txt",
      redistribution: "restricted",
    },
    hosts: ["maven.neoforged.net"],
    endpoints: {
      maven: "https://maven.neoforged.net/releases/net/neoforged/neoforge",
    },
    hashAlgos: ["sha1"],
    userAgentRequired: false,
    rateLimit: null,
    verifiedAt: "2026-11-17",
    status: "metadata-verified",
    warnings: ["installer-not-run"],
  },

  modrinth: {
    id: "modrinth",
    name: "Modrinth",
    kinds: ["modpack", "mod", "plugin", "datapack"],
    trust: "community-verified",
    official: false,
    license: {
      spdx: "NOASSERTION",
      name: "Per-project license (required in metadata)",
      url: "https://modrinth.com/legal/terms",
      redistribution: "unknown",
      notes: "Platform terms do not grant redistribution. Read project license before install.",
    },
    hosts: ["api.modrinth.com", "cdn.modrinth.com"],
    endpoints: {
      api: "https://api.modrinth.com/v2",
      docs: "https://docs.modrinth.com/api",
    },
    hashAlgos: ["sha1", "sha512"],
    userAgentRequired: true,
    rateLimit: { requests: 300, perSeconds: 60 },
    verifiedAt: "2026-11-17",
    status: "verified",
  },

  adoptium: {
    id: "adoptium",
    name: "Eclipse Adoptium / Temurin",
    kinds: ["java-runtime"],
    trust: "official",
    official: true,
    license: {
      spdx: "GPL-2.0-with-classpath-exception",
      name: "GPLv2 with Classpath Exception",
      url: "https://adoptium.net/docs/faq/",
      redistribution: "allowed",
    },
    hosts: ["api.adoptium.net", "github.com", "release-assets.githubusercontent.com"],
    endpoints: {
      api: "https://api.adoptium.net/v3",
    },
    hashAlgos: ["sha256"],
    userAgentRequired: false,
    rateLimit: null,
    verifiedAt: "2026-11-17",
    status: "verified",
    warnings: ["no-click-through"],
  },

  curseforge: {
    id: "curseforge",
    name: "CurseForge",
    kinds: ["modpack", "mod"],
    trust: "official",
    official: false,
    license: {
      spdx: "NOASSERTION",
      name: "CurseForge 3rd Party API Terms + per-project license",
      url: "https://support.curseforge.com/en/support/solutions/articles/9000207405",
      redistribution: "restricted",
      notes: "Requires non-transferable API key; quota/terms apply. No key configured; disabled by default.",
    },
    hosts: [],
    endpoints: { api: "https://api.curseforge.com/v1" }, // not enabled without key
    hashAlgos: ["sha1", "md5"],
    userAgentRequired: false,
    rateLimit: null,
    verifiedAt: null,
    status: "disabled",
    warnings: ["requires-user-api-key"],
  },
});

/** Add hosts reachable by a set of source ids. */
export function allowedHostsFor(sourceIds) {
  const hosts = new Set();
  for (const id of sourceIds) {
    const src = SOURCE_CATALOG[id];
    if (!src) throw new Error(`unknown source: ${id}`);
    if (src.status === "disabled") continue;
    for (const h of src.hosts) hosts.add(h);
  }
  return hosts;
}

export function getSource(id) {
  const src = SOURCE_CATALOG[id];
  if (!src) throw new Error(`unknown source: ${id}`);
  return src;
}

export const ENABLED_SOURCES = Object.freeze(
  Object.values(SOURCE_CATALOG).filter((s) => s.status !== "disabled").map((s) => s.id)
);
