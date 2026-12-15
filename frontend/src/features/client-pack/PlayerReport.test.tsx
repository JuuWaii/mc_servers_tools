import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { ClientPlan } from "../../api/client-pack";
import { CheckResult } from "../player-check/CheckResult";
import type { PlayerManifest, PlayerCheck } from "./verify";
import { PlayerReport } from "./PlayerReport";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function setup(count = 3) {
  const mods: PlayerManifest["mods"] = Array.from({length: count}, (_, i) => ({
    title: "Server mod " + (i + 1), project: "P" + String(i).padStart(7, "0"),
    version: "V" + String(i).padStart(7, "0"), size: 135 + i,
    sha512: createHash("sha512").update(String(i)).digest("hex"), client: i === count - 1 ? "optional" : "required",
  }));
  const plan = {
    mods, dependencies: { minecraft: "1.21.4", "fabric-loader": "0.16.10" }, versionId: "e".repeat(64),
    ready: true, configuredOnly: false, imported: false, downloadBytes: mods.reduce((n, m) => n + m.size, 0), excluded: 0,
  } as const satisfies ClientPlan;
  const result: PlayerCheck = {
    matches: mods.map((mod, i) => ({ mod, files: i === 0 ? ["private-player.jar", "private-backup.jar"] : [] })),
    extras: ["local-extra.jar"], unreadable: ["private-unreadable.jar"],
  };
  const player = render(<CheckResult result={result} plan={plan} heading={{ current: null }} />);
  const text = (screen.getByLabelText("核对摘要") as HTMLTextAreaElement).value;
  player.unmount();
  const ui = render(<PlayerReport plan={plan} disabled={false} />);
  fireEvent.click(screen.getByText("查看玩家反馈"));
  await screen.findByLabelText("玩家核对摘要");
  return { plan, text, ui };
}
const button = (name: string) => screen.getByRole("button", { name });
const area = () => screen.getByLabelText("玩家核对摘要");
const apply = (value: string) => {
  fireEvent.change(area(), { target: { value } });
  fireEvent.click(button("对照清单"));
};
const choose = (text: string, overrides: Partial<File> = {}) => {
  const bytes = new TextEncoder().encode(text);
  const file = { name: "private-name.txt", size: bytes.length, arrayBuffer: async () => bytes.buffer, ...overrides };
  fireEvent.change(screen.getByLabelText("选择核对摘要 TXT"), { target: { files: [file] } });
};

it("maps the actual checker summary to this server without sending the input or putting local names in the reply", async () => {
  const fetch = vi.fn(), writeText = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { plan, text } = await setup();
  expect(text).toContain(plan.versionId);
  expect(text).not.toMatch(/private|local|\.jar|Server mod/);
  fireEvent.change(area(), { target: { value: text } });
  fireEvent.keyDown(area(), { key: "Enter", metaKey: true });
  expect(screen.getByText("清单号一致")).toBeVisible();
  expect(screen.getByText("必需已匹配 1 / 2")).toBeVisible();
  expect(screen.getByText("Server mod 2")).toBeVisible();
  expect(screen.getByText("Server mod 1")).toBeVisible();
  expect(screen.queryByText("Server mod 3")).toBeNull();
  expect(screen.queryByLabelText("玩家核对摘要")).toBeNull();
  const suggestion = (screen.getByLabelText("给玩家的建议") as HTMLTextAreaElement).value;
  expect(suggestion).toMatch(/无法读取.*\n.*1 个必需模组.*\n.*重复/);
  expect(suggestion).not.toMatch(/Server mod|P0000000|private|http|\.jar/);
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.click(button("复制建议"));
  await screen.findByText("已复制建议。");
  expect(writeText).toHaveBeenCalledWith(suggestion);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(button("清除并查看下一份"));
  expect(area()).toHaveFocus();
  expect(area()).toHaveValue("");
  expect(screen.queryByText("清单号一致")).toBeNull();
});

it("separates legacy prefixes, mismatched packs and invalid input, and clears details on navigation", async () => {
  const { plan, text, ui } = await setup();
  apply(text.replace(plan.versionId, plan.versionId.slice(0, 12)));
  expect(screen.getByText(/仅清单号前 12/)).toBeVisible();
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  expect(area()).toHaveValue("");
  apply(text.replace(plan.versionId, "b".repeat(64)));
  expect(screen.getByText("清单号或游戏版本不同")).toBeVisible();
  expect(screen.queryByText("Server mod 2")).toBeNull();
  fireEvent.click(button("清除并查看下一份"));
  apply(text + "\nsecret: private token");
  expect(screen.getByRole("alert")).toBeVisible();
  expect(document.body.textContent).not.toContain("secret");
  expect(area()).toHaveValue("");
  apply(text);
  fireEvent.click(screen.getByText("查看玩家反馈"));
  await waitFor(() => expect(screen.queryByLabelText("给玩家的建议")).toBeNull());
  fireEvent.click(screen.getByText("查看玩家反馈"));
  await screen.findByLabelText("玩家核对摘要");
  apply(text);
  ui.rerender(<PlayerReport plan={{ ...plan }} disabled={false} />);
  expect(screen.queryByLabelText("给玩家的建议")).toBeNull();
});

it("reads bounded UTF-8 TXT, forgets the filename, rejects invalid bytes and ignores a canceled read", async () => {
  const { text } = await setup();
  const open = vi.fn();
  choose(text, { size: 65537, arrayBuffer: open });
  expect(screen.getByRole("alert")).toHaveTextContent("64 KiB");
  choose(text, { name: "private.pdf", arrayBuffer: open });
  expect(open).not.toHaveBeenCalled();
  const bytes = new TextEncoder().encode(text);
  let release!: (data: ArrayBuffer) => void;
  choose(text, { arrayBuffer: () => new Promise(resolve => { release = resolve; }) });
  fireEvent.click(button("取消读取"));
  await act(async () => { release(bytes.buffer); });
  expect(screen.queryByLabelText("给玩家的建议")).toBeNull();
  choose(text, { arrayBuffer: async () => bytes.fill(255).buffer });
  expect(await screen.findByRole("alert")).toHaveTextContent("无法核对");
  choose(text);
  await screen.findByText("清单号一致");
  expect(document.body.textContent).not.toContain("private-name");
});

it("pages long lists and leaves a selectable reply if clipboard access is unavailable", async () => {
  vi.stubGlobal("navigator", {});
  const { text } = await setup(25);
  apply(text);
  expect(screen.getAllByRole("listitem")).toHaveLength(6);
  fireEvent.click(screen.getByText(/继续查看/));
  expect(screen.getAllByRole("listitem")).toHaveLength(18);
  fireEvent.click(screen.getByText(/继续查看/));
  expect(screen.getAllByRole("listitem")).toHaveLength(24);
  fireEvent.click(button("复制建议"));
  expect(await screen.findByText(/已选中建议/)).toBeVisible();
  const field = screen.getByLabelText("给玩家的建议") as HTMLTextAreaElement;
  expect(field.selectionEnd).toBe(field.value.length);
});
