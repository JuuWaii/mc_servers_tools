export const presets = [0, 512, 1024, 2048, 5120, 10240];
export function rate(value: number) {
  if (!value) return "不限速";
  return value % 1024 === 0 ? value / 1024 + " MiB/s" : value + " KiB/s";
}

export function customRate(text: string, unit: string) {
  if (!/^\d{1,7}(?:\.\d{1,10})?$/.test(text)) return null;
  const value = Number(text) * (unit === "MiB/s" ? 1024 : 1);
  return Number.isSafeInteger(value) && value >= 1 && value <= 1048576 ? value : null;
}
