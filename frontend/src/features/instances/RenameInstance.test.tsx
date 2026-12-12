import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail } from "../../api/types";
import { ApiError } from "../../api/errors";
import { RenameInstance } from "./RenameInstance";

function setup() {
  const user = userEvent.setup();
  const renameInstance = vi.fn(), refresh = vi.fn(), notify = vi.fn();
  const view = (name = "原名称", nameEtag = '"v1"') => <RenameInstance
    api={{ renameInstance } as unknown as ApiClient}
    instance={{ id: "a", state: "running", name, nameEtag } as InstanceDetail}
    refresh={refresh} onNotify={notify} />;
  const { rerender } = render(view());
  const open = async () => {
    await user.click(screen.getByRole("button", { name: "重命名实例" }));
    return screen.getByLabelText("实例名称");
  };
  return { user, renameInstance, refresh, notify, open, change: () => rerender(view("另一窗口", '"v2"')) };
}

it("submits the trimmed name by keyboard and refreshes the current instance and directory", async () => {
  const { user, renameInstance, refresh, notify, open } = setup();
  renameInstance.mockResolvedValue({ instance: { name: "雨林" } });
  const input = await open();
  expect(input).toHaveFocus();
  expect(screen.getByText("保存名称")).toBeDisabled();
  await user.keyboard(" 雨林 {Enter}");
  expect(renameInstance).toHaveBeenCalledExactlyOnceWith("a", "雨林", '"v1"');
  expect(refresh).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps the draft across incoming events without silently adopting the new revision", async () => {
  const { user, renameInstance, change, open } = setup();
  const input = await open();
  await user.keyboard("草原");
  change();
  expect(input).toHaveValue("草原");
  expect(screen.getByText("保存名称")).toBeDisabled();
  await user.keyboard("{Enter}{Escape}");
  expect(renameInstance).not.toHaveBeenCalled();
  expect(await open()).toHaveValue("另一窗口");
});

it("refreshes on 412 and requires a new confirmation", async () => {
  const { user, renameInstance, refresh, open } = setup();
  renameInstance.mockRejectedValue(new ApiError({ code: "PRECONDITION_FAILED", status: 412, message: "过期" }));
  await open();
  await user.keyboard("草原{Enter}");
  expect(await screen.findByText(/名称已变更/)).toBeInTheDocument();
  expect(screen.getByText("保存名称")).toBeDisabled();
  expect(refresh).toHaveBeenCalledOnce();
});
