// 0.1.13 used the decimal build 0113. Reserve the first 113 build
// numbers, then encode each release component in a separate numeric field.
export function bundleVersion(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d?)\.(0|[1-9]\d?)$/.test(version)) {
    throw new Error("Invalid macOS release version");
  }
  const [major, minor, patch] = version.split(".").map(Number);
  if (major > 9885) throw new Error("macOS bundle version out of range");
  return [114 + major, minor, patch].join(".");
}
