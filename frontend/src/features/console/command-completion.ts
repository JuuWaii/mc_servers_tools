const COMMANDS = [
  "advancement", "ban", "ban-ip", "banlist", "clear", "data", "deop", "difficulty", "effect", "enchant", "execute",
  "experience", "fill", "function", "gamemode", "gamerule", "give", "help", "kick", "kill", "list", "locate", "me",
  "msg", "op", "pardon", "pardon-ip", "particle", "playsound", "reload", "say", "save-all", "save-off", "save-on",
  "schedule", "scoreboard", "seed", "setblock", "setworldspawn", "spawnpoint", "spectate", "stop", "summon",
  "tag", "team", "teleport", "tell", "tellraw", "time", "title", "tp", "weather", "whitelist", "worldborder", "xp",
];
const FIRST_PLAYER = new Set(["ban", "clear", "deop", "enchant", "give", "kick", "kill", "msg", "op", "pardon",
  "spawnpoint", "tag", "teleport", "tell", "tellraw", "title", "tp", "w"]);
const SECOND_PLAYER = new Set(["effect", "experience", "gamemode", "teleport", "tp", "whitelist", "xp"]);

export function getCommandCompletion(value: string, caret: number, players: string[]) {
  let start = caret;
  let end = caret;
  while (start > 0 && !/\s/.test(value.charAt(start - 1))) start -= 1;
  while (end < value.length && !/\s/.test(value.charAt(end))) end += 1;
  const preceding = value.slice(0, start).trim().toLowerCase().replace(/^\//, "").split(/\s+/).filter(Boolean);
  const slash = preceding.length === 0 && value.charAt(start) === "/" ? "/" : "";
  const [command = ""] = preceding;
  const source = preceding.length === 0 ? COMMANDS
    : (preceding.length === 1 && FIRST_PLAYER.has(command)) || (preceding.length === 2 && SECOND_PLAYER.has(command))
      ? players : [];
  const prefix = value.slice(start + slash.length, caret).toLowerCase();
  const options = source.filter((choice) => choice.toLowerCase().startsWith(prefix)).sort();
  return { start, end, slash, options };
}

export function completeCommand(value: string, completion: ReturnType<typeof getCommandCompletion>, choice: string) {
  const { start, end, slash } = completion;
  const insert = slash + choice + (end === value.length ? " " : "");
  return { value: value.slice(0, start) + insert + value.slice(end), caret: start + insert.length };
}
