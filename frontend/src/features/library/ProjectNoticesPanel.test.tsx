import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectNoticesPanel } from "./ProjectNoticesPanel";

afterEach(() => vi.unstubAllGlobals());

it("describes project, distributed software, component publishers, and instance EULA", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  render(<ProjectNoticesPanel />);

  const project = screen.getByRole("region", { name: "项目许可" });
  expect(within(project).getByText("此版本的 MC-001 仓库没有单独的项目许可文件。")).toBeVisible();
  const distributed = screen.getByRole("region", { name: "随应用分发的声明与许可" });
  expect(within(distributed).getByText("Contents/Resources/NOTICE")).toBeVisible();
  expect(within(distributed).getByText("Contents/Resources/runtime/LICENSE-node")).toBeVisible();
  const download = within(distributed).getByRole("link", { name: /下载第三方许可文本/ });
  expect(download).toHaveAttribute("href", "/app/LICENSES.txt");
  expect(download).toHaveAttribute("download", "LICENSES.txt");
  expect(screen.getByRole("link", { name: "Modrinth 平台使用条款" })).toHaveAttribute("href", "https://modrinth.com/legal/terms/");
  const eula = screen.getByRole("region", { name: "Minecraft Java 版服务端协议" });
  expect(within(eula).getByText(/在要启动的实例中/)).toBeVisible();
  expect(within(eula).getByRole("link", { name: "阅读 Minecraft 官方 EULA" }))
    .toHaveAttribute("href", "https://www.minecraft.net/en-us/eula");
  expect(within(eula).queryByRole("button")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("opens the same-origin license text with the keyboard and treats it as text", async () => {
  const content = "# Licenses\nReact (MIT)\n<script>example text</script>";
  const fetch = vi.fn().mockResolvedValue(new Response(content));
  vi.stubGlobal("fetch", fetch);
  const user = userEvent.setup();
  render(<ProjectNoticesPanel />);
  await user.tab();
  await user.tab();
  const disclosure = screen.getByRole("button", { name: "在此页阅读第三方许可文本" });
  expect(disclosure).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(disclosure).toHaveAttribute("aria-expanded", "true");
  const textRegion = await screen.findByRole("region", { name: "第三方许可文本" });
  expect(textRegion.textContent).toBe(content);
  expect(textRegion.querySelector("script")).toBeNull();
  expect(fetch).toHaveBeenCalledWith("/app/LICENSES.txt");
  await user.tab();
  expect(textRegion).toHaveFocus();
});
