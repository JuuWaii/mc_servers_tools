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
