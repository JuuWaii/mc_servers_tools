import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import type { PluginTranslationSnapshot } from "../../api/plugin-settings-translation";
import { PluginSettingsTranslationControls, usePluginSettingsTranslation } from "./PluginSettingsTranslation";

const provider = { mode: "external", destination: "https://fixture.invalid", scope: "fixture-scope" } as const;
const fieldId = '["allow-flight"]';

function Page({ api, file = "config.yml" }: { api: ApiClient; file?: string }) {
  const translation = usePluginSettingsTranslation({
    api, instanceId: "fixture-instance", componentId: "plugin:fixture", file, etag: `"${file}"`, canOperate: true,
  });
  return (
    <>
      <PluginSettingsTranslationControls translation={translation} />
      {translation.translations[fieldId]?.description ? <p>{translation.translations[fieldId].description}</p> : null}
      <p>Allow players to fly.</p>
    </>
  );
}

describe("plugin settings translation", () => {
  it("requires confirmation, loads in batches, and applies the current grant to a newly opened file", async () => {
    const user = userEvent.setup();
    const attempts: Array<{ method?: string; path: string; body: Record<string, unknown> | null }> = [];
    let granted = false;
    const completed = new Map<string, number>();
    const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
      const url = new URL(String(path), "https://local.invalid");
      const file = url.searchParams.get("file") ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      attempts.push({ method: init?.method, path: url.pathname, body });
      if (body?.action === "enable") granted = true;
      if (body?.action === "disable") granted = false;
      if (body?.action === "translate") completed.set(file, (completed.get(file) ?? 0) + 1);
      const count = completed.get(file) ?? 0;
      const response: PluginTranslationSnapshot = {
        etag: `"${file}"`, provider, granted,
        working: false, pendingCount: 2 - count, unavailableCount: 0,
        translations: count ? [{ id: fieldId, description: file === "config.yml" ? "允许玩家飞行。" : "新文件的译文。" }] : [],
      };
      return Response.json(response);
    });
    const api = new ApiClient({ fetchImpl, tokenProvider: () => "fixture-local-session-token" });
    const { rerender } = render(<Page api={api} />);
    const begin = await screen.findByRole("button", { name: "开启自动汉化" });
    const clickBegin = () => user.click(begin);
    await clickBegin();
    const confirm = screen.getByRole("group", { name: "确认向外部翻译服务发送说明" });
    expect(within(confirm).getByRole("heading")).toHaveFocus();
    expect(within(confirm).getByText(/https:\/\/fixture.invalid/)).toBeVisible();
    expect(within(confirm).getByText(/配置值、密钥、文件和实例资料保留在本机/)).toBeVisible();
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(attempts).toEqual([{ method: "GET", path: "/api/v1/instances/fixture-instance/components/plugin%3Afixture/settings/translation", body: null }]);
    expect(begin).toHaveFocus();
    await clickBegin();
    await user.click(screen.getByRole("button", { name: "确认并开启" }));
    expect(await screen.findByText("允许玩家飞行。")).toBeVisible();
    await waitFor(() => expect(attempts.filter(x => x.body?.action === "translate")).toHaveLength(2));
    expect(attempts[1]?.body).toEqual({ action: "enable", providerScope: provider.scope, confirmOutbound: true });
    expect(screen.getByText("Allow players to fly.")).toBeVisible();
    expect(fetchImpl.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);

    rerender(<Page api={api} file="new-settings.yml" />);
    expect(screen.queryByText("允许玩家飞行。")).not.toBeInTheDocument();
    expect(await screen.findByText("新文件的译文。")).toBeVisible();
    await waitFor(() => expect(attempts.filter(x => x.body?.action === "translate")).toHaveLength(4));
    expect(attempts.filter(x => x.body?.action === "enable")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "关闭自动汉化" }));
    await waitFor(() => expect(attempts.at(-1)?.body).toEqual({ action: "disable" }));
    expect(screen.getByText("新文件的译文。")).toBeVisible();
  });

  it("leaves the original usable when the model is unavailable", async () => {
    const api = new ApiClient({
      fetchImpl: vi.fn(async (_path, init) => {
        if (init?.method === "POST") return new Response(null, { status: 503 });
        const response: PluginTranslationSnapshot = {
          etag: '"config.yml"', provider, granted: true,
          working: false, pendingCount: 1, unavailableCount: 0, translations: [],
        };
        return Response.json(response);
      }),
    });
    render(<Page api={api} />);
    expect(await screen.findByText(/暂时无法自动汉化/)).toBeVisible();
    expect(screen.getByText("Allow players to fly.")).toBeVisible();
    expect(screen.getByRole("button", { name: "重试翻译状态" })).toBeVisible();
  });
});
