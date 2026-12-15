import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupProgress } from "./backup-export";
import { BackupRate } from "./BackupRate";

const mib = 1024 ** 2;
const data = (amount: number, extra: Partial<BackupProgress> = {}): BackupProgress =>
  ({ received: amount * mib, total: null, finishing: false, ...extra });
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe("世界归档接收速度", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] }); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("samples new bytes only, hides stale rates and never guesses the length of chunked gzip", () => {
    const { rerender, container, unmount } = render(<BackupRate progress={data(48)} />);
    tick(500);
    rerender(<BackupRate progress={data(49)} />);
    tick(500);
    expect(screen.getByText("1.0 MiB/s")).toBeVisible();
    rerender(<BackupRate progress={data(50)} />);
    tick(1000);
    expect(container.textContent).toBe("1.0 MiB/s");
    tick(4500);
    expect(container.textContent).toBe("等待新数据…");
    rerender(<BackupRate progress={data(51)} />);
    tick(500);
    expect(container.textContent).toContain("/s");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("estimates only after two seconds with a known wire length", () => {
    const total = 20 * mib;
    const { rerender, container } = render(<BackupRate progress={data(8, { total })} />);
    rerender(<BackupRate progress={data(9, { total })} />);
    tick(1000);
    expect(container.textContent).toBe("1.0 MiB/s");
    rerender(<BackupRate progress={data(10, { total })} />);
    tick(1000);
    expect(container.textContent).toBe("1.0 MiB/s · 约剩 10 秒");
    rerender(<BackupRate progress={data(20, { total })} />);
    expect(container).toBeEmptyDOMElement();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops timers during pauses, checks, retries, cancellation and final writes", () => {
    const { rerender, container } = render(<BackupRate progress={data(1)} />);
    const transitions: Array<Partial<BackupProgress> & { cancelling?: boolean }> = [
      { control: { state: "pausing" } }, { control: { state: "paused", resume: vi.fn() } },
      { control: { state: "checking" } }, { reconnect: { attempt: 1, delay: 1 } },
      { reconnect: { attempt: 1, delay: 0 } }, { cancelling: true }, { finishing: true },
    ];
    for (const action of transitions) {
      rerender(<BackupRate progress={data(1)} />);
      rerender(<BackupRate progress={data(2)} />);
      tick(1000);
      expect(container.textContent).toContain("/s");
      rerender(<BackupRate progress={{ ...data(2), ...action }} />);
      expect(container).toBeEmptyDOMElement();
      expect(vi.getTimerCount()).toBe(0);
    }
    const resumedFrom = 80 * mib;
    rerender(<BackupRate progress={data(80, { resumedFrom })} />);
    tick(10_000);
    expect(container).toBeEmptyDOMElement();
    rerender(<BackupRate progress={data(81, { resumedFrom })} />);
    rerender(<BackupRate progress={data(83, { resumedFrom })} />);
    tick(1000);
    expect(container.textContent).toBe("2.0 MiB/s");
    rerender(<BackupRate progress={data(91, { resumedFrom: 90 * mib })} />);
    expect(container).toBeEmptyDOMElement();
  });
});
