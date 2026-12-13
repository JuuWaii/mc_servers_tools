import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import type { InstanceSummary, Meta } from "../../api/types";
import { SettingsPage } from "../settings/SettingsPage";
import { WatchSettings } from "./WatchSettings";

vi.mock("../settings/AiSettingsPanel", () => ({ AiSettingsPanel: () => null }));
const instances = Array.from({ length: 13 }, (_, i) => ({ id: "id-" + i, name: "服务器" + i })) as InstanceSummary[];

it("旧版和非管理会话没有管理入口，只有明确授权且展开后才加载", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ items: [] }));
  const props = { api: new ApiClient({ fetchImpl }), instances, onThemeChange: vi.fn(), onAiSettingsChanged: vi.fn(),
    themeChoice: "system" as const, auth: { hasToken: true, onOpenToken: vi.fn(), onClearToken: vi.fn() } };
  const ui = (value?: boolean) => <SettingsPage {...props} meta={{ canManageWatch: value } as Meta} />;
  const view = render(ui());
  expect(screen.queryByText(/管理邀请/)).toBeNull();
  view.rerender(ui(false));
  expect(screen.queryByText(/管理邀请/)).toBeNull();
  view.rerender(ui(true));
  expect(fetchImpl).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(/管理邀请/));
  await screen.findByText(/没有待兑换/);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("选取上限、过滤保留、分开复制地址与原码、撤销后清除原码", async () => {
  const user = userEvent.setup();
  let pending = false;
  const expiresAtMs = Date.now() + 300000;
  const instanceIds = instances.slice(0, 12).map(item => item.id);
  const invitation = { id: "temporary", durationMinutes: 720, expiresAtMs };
  const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
    if (init?.method === "POST") {
      pending = true;
      return Response.json({ ...invitation, code: "0123456789ABCDEF" }, { status: 201 });
    }
    if (init?.method === "DELETE") {
      pending = false;
      return Response.json({ revoked: true });
    }
    return Response.json({ items: pending ? [{ ...invitation, instanceIds, state: "pending", createdAtMs: Date.now() }] : [] });
  });
  render(<WatchSettings api={new ApiClient({ fetchImpl, tokenProvider: () => "synthetic" })} instances={instances} />);
  await user.click(screen.getByText(/管理邀请/));
  await screen.findByText(/没有待兑换/);
  const issue = screen.getByRole("button", { name: "生成邀请码" });
  expect(issue).toBeDisabled();
  const choices = screen.getAllByRole("checkbox");
  for (const box of choices.slice(0, 12)) fireEvent.click(box);
  expect(choices.at(-1)).toBeDisabled();
  await user.type(screen.getByRole("searchbox"), "服务器12");
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  expect(screen.getByRole("checkbox")).toBeDisabled();
  await user.selectOptions(screen.getByRole("combobox"), "720");
  await user.click(issue);
  await screen.findByText("待兑换");
  expect(fetchImpl).toHaveBeenCalledWith("/api/v1/watch/invitations", expect.objectContaining({
    method: "POST", cache: "no-store", redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer synthetic" }),
    body: JSON.stringify({ instanceIds, durationMinutes: 720 }),
  }));
  await user.click(screen.getByText("复制地址"));
  expect(await navigator.clipboard.readText()).toBe(location.origin + "/app/#watch");
  await user.click(screen.getByText("复制邀请码"));
  expect(await navigator.clipboard.readText()).toBe("0123 4567 89AB CDEF");
  await user.click(screen.getByRole("button", { name: /^撤销/ }));
  await screen.findByText(/没有待兑换/);
  expect(fetchImpl).toHaveBeenCalledWith("/api/v1/watch/invitations/temporary", expect.objectContaining({ method: "DELETE" }));
  expect(screen.queryByText(/0123 4567/)).toBeNull();
});

it("管理权限失效时清除尚在展示的码，拒绝继续签发", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const item = { id: "temporary", durationMinutes: 15, expiresAtMs: Date.now() + 300000 };
  fetchImpl.mockResolvedValueOnce(Response.json({ items: [] }))
    .mockResolvedValueOnce(Response.json({ ...item, code: "0123456789ABCDEF" }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ items: [{ ...item, state: "pending", instanceIds: ["id-0"] }] }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 }));
  render(<WatchSettings api={new ApiClient({ fetchImpl })} instances={instances.slice(0, 1)} />);
  fireEvent.click(screen.getByText(/管理邀请/));
  await screen.findByText(/没有待兑换/);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByText("生成邀请码"));
  await screen.findByText("待兑换");
  expect(screen.getByText("复制邀请码")).toBeInTheDocument();
  fireEvent.click(screen.getByText("刷新邀请"));
  await waitFor(() => expect(screen.queryByText("复制邀请码")).toBeNull());
  expect(screen.getByRole("checkbox")).toBeDisabled();
});
