import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PrepareRepair } from "./PrepareRepair";

const revision = "8".repeat(32);
function setup() {
  const api = { prepareRepair: vi.fn() };
  const refresh = vi.fn();
  const user = userEvent.setup();
  render(<PrepareRepair api={api} name="暮色湾" instanceId="coast" revision={revision} refresh={refresh} />);
  return { api, refresh, user };
}

const button = (name: string) => screen.getByRole("button", { name });

describe("prepare for repair", () => {
  it("keeps cancellation local and accepts one fresh confirmation", async () => {
    const { api, refresh, user } = setup();
    await user.click(button("进入停服维护"));
    expect(screen.getByRole("dialog")).toHaveTextContent("未确认世界保存");
    await user.keyboard("{Escape}");
    expect(api.prepareRepair).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    await user.click(button("进入停服维护"));
    let resolve!: () => void;
    api.prepareRepair.mockImplementation(() => new Promise(done => {
      resolve = () => done({ state: "stopped", save: "unconfirmed" });
    }));
    const confirm = button("确认进入维护");
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(api.prepareRepair).toHaveBeenCalledExactlyOnceWith("coast", revision);
    expect(button("取消")).toBeDisabled();
    resolve();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("requires a refresh on rejected or unrecognized acknowledgements", async () => {
    const { api, refresh, user } = setup();
    api.prepareRepair.mockResolvedValue({ state: "stopped", save: "confirmed" });
    await user.click(button("进入停服维护"));
    await user.click(button("确认进入维护"));
    expect(button("确认进入维护")).toBeDisabled();
    await user.click(button("关闭并刷新"));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(api.prepareRepair).toHaveBeenCalledTimes(1);
  });
});
