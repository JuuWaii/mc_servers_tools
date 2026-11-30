import { describe, expect, it } from "vitest";
import { completeCommand, getCommandCompletion } from "./command-completion";

describe("Minecraft console completion", () => {
  it("completes only the token under the caret and preserves the slash", () => {
    const value = "/ga survival Alice";
    const suggestion = getCommandCompletion(value, 3, ["Alice"]);
    expect(suggestion.options).toEqual(["gamemode", "gamerule"]);
    expect(completeCommand(value, suggestion, "gamemode")).toEqual({ value: "/gamemode survival Alice", caret: 9 });
  });

  it("completes authorized roster names at the relevant argument", () => {
    const value = "kick al";
    const suggestion = getCommandCompletion(value, value.length, ["Alice", "Alphonse", "Bob"]);
    expect(suggestion.options).toEqual(["Alice", "Alphonse"]);
    expect(completeCommand(value, suggestion, "Alice")).toEqual({ value: "kick Alice ", caret: 11 });
    expect(getCommandCompletion("gamemode creative B", 19, ["Bob"]).options).toEqual(["Bob"]);
    expect(getCommandCompletion("say al", 6, ["Alice"]).options).toEqual([]);
  });
});
