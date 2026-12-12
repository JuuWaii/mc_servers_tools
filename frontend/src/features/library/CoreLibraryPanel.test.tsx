import { ApiError } from "../../api/errors";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { CoreLibraryPanel } from "./CoreLibraryPanel";

it("only loads the official version catalog when asked, and clears previous options when the source changes", async () => {
  const user = userEvent.setup();
  const listCoreVersions = vi.fn(async (source: string) => ({ source, versions: ["1.21.4"] }));
  render(<CoreLibraryPanel api={{ listCoreVersions } as unknown as ApiClient} meta={null} />);
  expect(listCoreVersions).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "读取官方版本" }));
  expect(await screen.findByRole("option", { name: "1.21.4" })).toBeVisible();
  expect(listCoreVersions).toHaveBeenCalledExactlyOnceWith("mojang");
  await user.selectOptions(screen.getByRole("combobox", { name: "服务端核心" }), "purpur");
  expect(screen.queryByRole("option", { name: "1.21.4" })).toBeNull();
  expect(listCoreVersions).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "读取官方版本" }));
  expect(listCoreVersions).toHaveBeenLastCalledWith("purpur");
});

it("recovers a failed Mojang catalog request on explicit retry without a duplicate download", async () => {
  const user = userEvent.setup();
  const listCoreVersions = vi.fn()
    .mockRejectedValueOnce(new ApiError({ code: "HTTP_ERROR", status: 502, message: "版本目录暂不可用" }))
    .mockResolvedValueOnce({ source: "mojang", versions: ["1.21.4"] });
  render(<CoreLibraryPanel api={{ listCoreVersions } as unknown as ApiClient} meta={null} />);
  await user.click(screen.getByRole("button", { name: "读取官方版本" }));
  const retry = await screen.findByRole("button", { name: "重试" });
  expect(listCoreVersions).toHaveBeenCalledExactlyOnceWith("mojang");
  await user.click(retry);
  expect(await screen.findByRole("option", { name: "1.21.4" })).toBeVisible();
  expect(listCoreVersions).toHaveBeenCalledTimes(2);
});
