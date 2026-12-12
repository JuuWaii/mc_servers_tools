import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiClient } from "../../api/client";
import { CommandBar } from "./CommandBar";

function setup() {
  const sendConsole = vi.fn().mockResolvedValue({ accepted: true });
  const user = userEvent.setup();
  render(<CommandBar api={{ sendConsole } as unknown as ApiClient} instanceId="a" instanceName="测试服"
    players={["Alice", "Alex"]} canSend onNotify={() => {}} />);
  return { sendConsole, user, input: screen.getByLabelText("控制台命令") };
}

it("keeps IME candidate keys separate from completion, history and submit", async () => {
  const { sendConsole, input, user } = setup();
  await user.click(input);
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "say 你好" } });
  for (const key of ["ArrowUp", "Tab", "Enter"]) fireEvent.keyDown(input, { key, isComposing: true });
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  expect(sendConsole).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(sendConsole).toHaveBeenCalledExactlyOnceWith("a", "say 你好");
  await user.keyboard("草稿{ArrowUp}");
  expect(input).toHaveValue("say 你好");
  await user.keyboard("{ArrowDown}");
  expect(input).toHaveValue("草稿");
});

it("separates candidate selection from high-risk execution and restores focus on cancel", async () => {
  const { sendConsole, user, input } = setup();
  await user.type(input, "/op Al{Tab}{ArrowDown}{Enter}");
  expect(input).toHaveValue("/op Alice ");
  expect(sendConsole).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("dialog")).toHaveTextContent("op Alice");
  await user.keyboard("{Escape}");
  expect(sendConsole).not.toHaveBeenCalled();
  expect(input).toHaveFocus();
  await user.keyboard("{Enter}");
  await user.click(screen.getByRole("button", { name: "确认发送" }));
  expect(sendConsole).toHaveBeenCalledExactlyOnceWith("a", "op Alice");
});

it("does not retain login commands in recall or lose text on failure", async () => {
  const { sendConsole, user, input } = setup();
  await user.type(input, "login fixture{Enter}{ArrowUp}");
  expect(input).toHaveValue("");
  sendConsole.mockRejectedValueOnce(new Error("unavailable"));
  await user.type(input, "list{Enter}");
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(input).toHaveValue("list");
});
