import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LocalEulaInstructions } from "./LocalEulaInstructions";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("provides the official link and directs browser users to the desktop", () => {
  render(<LocalEulaInstructions instanceId="fixture" busy={false} onRefresh={vi.fn()} />);
  expect(screen.getByRole("link", { name: "Minecraft 官方协议" })).toHaveAttribute("href", "https://www.minecraft.net/en-us/eula");
  expect(screen.getByText(/用 MC-001 桌面应用确认/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "确认 Minecraft EULA" })).not.toBeInTheDocument();
});

it("sends only the current instance to the native prompt and refreshes after a recorded confirmation", async () => {
  const postMessage = vi.fn().mockResolvedValue({ state: "accepted" });
  const refresh = vi.fn();
  vi.stubGlobal("webkit", { messageHandlers: { confirmInstanceEula: { postMessage } } });
  render(<LocalEulaInstructions instanceId="fixture-a" busy={false} onRefresh={refresh} />);
  fireEvent.click(screen.getByRole("button", { name: "确认 Minecraft EULA" }));
  expect(postMessage).toHaveBeenCalledExactlyOnceWith("fixture-a");
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
});

it("cancellation leaves eligibility alone and a stale confirmation can be retried", async () => {
  const postMessage = vi.fn()
    .mockResolvedValueOnce({ state: "cancelled" })
    .mockResolvedValueOnce({ state: "error", reason: "EULA_CHANGED" });
  const refresh = vi.fn();
  vi.stubGlobal("webkit", { messageHandlers: { confirmInstanceEula: { postMessage } } });
  render(<LocalEulaInstructions instanceId="fixture-b" busy={false} onRefresh={refresh} />);
  const confirm = screen.getByRole("button", { name: "确认 Minecraft EULA" });
  fireEvent.click(confirm);
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(refresh).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  expect(await screen.findByRole("alert")).toHaveTextContent("实例或 EULA 文件已变化");
  expect(confirm).toBeEnabled();
  expect(refresh).not.toHaveBeenCalled();
});
