// Vanilla and common dedicated-server consoles log a complete roster in response
// to "list". Status ping samples can be truncated, so they are not used here.
const SERVER_INFO = /^(?:\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s*)?\[Server thread\/INFO\](?:\s+\[minecraft\/(?:DedicatedServer|MinecraftServer)\])?:\s*(.*)$/;
const PAPER_INFO = /^\[\d{2}:\d{2}:\d{2}(?:\.\d+)? INFO\]:\s*(.*)$/;
const LIST_MESSAGE = /^There are (\d+)(?: of a max of |\s*\/\s*)(\d+) players online:\s*(.*)$/;
const MINECRAFT_NAME = /^[A-Za-z0-9_]{1,16}$/;
const ACTIONS = new Set(['op', 'deop', 'ban', 'pardon', 'kick']);

export function parseMinecraftRoster(entry) {
  if (entry.stream !== 'stdout' || entry.line.length > 65536) return null;
  const line = entry.line.replace(/\x1b\[[0-9;]*m/g, '');
  const consoleMessage = SERVER_INFO.exec(line) ?? PAPER_INFO.exec(line);
  const match = consoleMessage && LIST_MESSAGE.exec(consoleMessage[1].trim());
  if (!match) return null;
  const online = Number(match[1]);
  const max = Number(match[2]);
  const players = match[3] === '' ? [] : match[3].split(/,\s*/);
  if (![online, max].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647)) return null;
  if (players.length !== online || players.some(player => !MINECRAFT_NAME.test(player))) return null;
  if (new Set(players.map(player => player.toLowerCase())).size !== players.length) return null;
  return { online, max, players, reason: null };
}

export function playerActionCommand(input) {
  const { action, player, reason } = input ?? {};
  if (!ACTIONS.has(action) || typeof player !== 'string' || !MINECRAFT_NAME.test(player)) return null;
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 160 || /[\p{C}\p{Zl}\p{Zp}]/u.test(reason) ||
    (action !== 'kick' && action !== 'ban'))) return null;
  const message = reason?.trim();
  return message ? `${action} ${player} ${message}` : `${action} ${player}`;
}
