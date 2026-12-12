// Accept-Encoding negotiation is confined to fingerprinted console assets.
// No header means identity, which is also the fallback for older app bundles.
export function staticEncoding(header, gzipAvailable) {
  if (!header) return 'identity';
  const weights = new Map();
  for (const item of header.toLowerCase().split(',')) {
    const [token, ...parameters] = item.trim().split(';').map(part => part.trim());
    if (!['gzip', 'identity', '*'].includes(token)) continue;
    const quality = parameters.length === 0 ? 1 :
      parameters.length === 1 && /^q\s*=\s*(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(parameters[0])
        ? Number(parameters[0].split('=')[1]) : 0;
    weights.set(token, Math.min(quality, weights.get(token) ?? 1));
  }
  const gzip = weights.get('gzip') ?? weights.get('*') ?? 0;
  const identity = weights.get('identity');
  if (gzipAvailable && gzip > 0 && gzip >= (identity ?? 0)) return 'gzip';
  if (identity === 0 || (identity === undefined && weights.get('*') === 0)) return null;
  return 'identity';
}
