import { useRef, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LogLine } from "../../api/types";
import { LogReader } from "./LogReader";

afterEach(cleanup);
const make = (n: number) => Array.from({ length: n }, (_, i) => ({
  tsMs: 1765000000000 + i, seq: i + 1, level: i === 488 ? "error" : "info",
  line: [2, 488, 1720].includes(i) ? "警告 · [A.*] <b> " + i : "收到消息 " + i,
}));
function Fixture({ logs, reload = vi.fn(), clear = vi.fn() }: {
  logs: LogLine[]; reload?: () => void; clear?: () => void;
}) {
  const [level, setLevel] = useState("all");
  return <LogReader logs={logs} loading={false} level={level} setLevel={setLevel}
    search={useRef<HTMLInputElement>(null)} reload={reload} clear={clear} />;
}
const search = () => screen.getByRole("textbox", { name: "搜索日志正文" });
const fill = (value: string) => fireEvent.change(search(), { target: { value } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const active = () => document.querySelector(".logline[aria-current] .logline__seq")?.textContent;
const ids = () => Array.from(document.querySelectorAll(".logline__seq"), el => Number(el.textContent));

// These two full-history jsdom checks can take >5s on shared Intel CI.
// Keep the 2,000-line traversal and all match/position assertions intact.
it("pages through every retained line while new events arrive in the background", () => {
  const log = make(2000);
  const view = render(<Fixture logs={log} />);
  const last = ids();
  expect(last).toHaveLength(160);
  expect(last[0]).toBe(1841);
  fireEvent.keyDown(screen.getByRole("log"), { key: "PageUp" });
  expect(ids()[0]).toBe(1681);
  view.rerender(<Fixture logs={make(2003).slice(3)} />);
  expect(ids()[0]).toBe(1681);
  const visited = [...ids(), ...last];
  const earlier = screen.getByRole("button", { name: "更早" });
  for (let i = 0; i < 11; i++) { fireEvent.click(earlier); visited.unshift(...ids()); }
  expect(visited).toEqual(Array.from({ length: 2000 }, (_, i) => i + 1));
  expect(screen.getByRole("button", { name: "更早" })).toBeDisabled();
  fireEvent.keyDown(screen.getByRole("log"), { key: "PageDown" });
  expect(ids()[0]).toBe(81);
  press(/回到底部.*3 条新日志/);
  expect(ids().at(-1)).toBe(2003);
}, 15_000);

it("finds ordinary text with context, ignores case and cycles without running markup or patterns", () => {
  const ui = render(<Fixture logs={make(1900)} />);
  fill("警告 · [a.*] <b>");
  expect(screen.getByText("1 / 3")).toBeVisible();
  expect(active()).toBe("3");
  expect(document.querySelector(".logline b")).toBeNull();
  expect(document.querySelector(".logline mark")).toHaveTextContent("警告 · [A.*] <b>");
  expect(ids()).toContain(4);
  fireEvent.keyDown(search(), { key: "Enter", isComposing: true });
  expect(active()).toBe("3");
  fireEvent.keyDown(search(), { key: "Enter" });
  expect(active()).toBe("489");
  expect(ids()[80]).toBe(489);
  press("下一处匹配");
  expect(active()).toBe("1721");
  press("下一处匹配");
  expect(active()).toBe("3");
  fireEvent.keyDown(search(), { key: "Enter", shiftKey: true });
  expect(active()).toBe("1721");
  press("上一处匹配");
  expect(active()).toBe("489");
  ui.rerender(<Fixture logs={make(1901)} />);
  expect(active()).toBe("489");
  expect(screen.getByRole("log")).toHaveAttribute("aria-live", "off");
  fireEvent.keyDown(search(), { key: "Escape" });
  expect(search()).toHaveValue("");
  expect(document.querySelector("mark")).toBeNull();
  expect(ids()[80]).toBe(489);
  press(/回到底部/);
  expect(ids().at(-1)).toBe(1901);
  expect(screen.getByRole("log")).toHaveAttribute("aria-live", "polite");
}, 15_000);

it("searches the selected level, without removing non-matching rows of context", () => {
  render(<Fixture logs={make(550)} />);
  fill("警告");
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "error" } });
  expect(screen.getByText("1 / 1")).toBeVisible();
  expect(ids()).toEqual([489]);
  fill("missing");
  expect(screen.getByText("无匹配")).toBeVisible();
  expect(screen.getByRole("button", { name: "上一处匹配" })).toBeDisabled();
  expect(active()).toBeUndefined();
  expect(ids()).toEqual([489]);
  press("清空搜索");
  expect(search()).toHaveFocus();
});

it("keeps character offsets for an expanding lowercase letter and safely marks truncated output", () => {
  render(<Fixture logs={[{ ...make(1)[0]!, line: "İ · Hello 工坊", truncated: true, tsMs: NaN }]} />);
  fill("hello 工坊");
  expect(document.querySelector("mark")?.textContent).toBe("Hello 工坊");
  expect(screen.getByText("已截断")).toBeVisible();
  expect(screen.getByText("—")).toBeVisible();
});

it("distinguishes a narrower layout from a deliberate upward scroll", () => {
  const v = render(<Fixture logs={make(240)} />);
  const pane = screen.getByRole("log");
  Object.defineProperties(pane, {
    clientWidth: { value: 280 }, clientHeight: { value: 80 }, scrollHeight: { value: 710 },
  });
  pane.scrollTop = 330;
  fireEvent.scroll(pane);
  expect(screen.getByText("暂停跟随")).toBeVisible();
  expect(pane.scrollTop).toBe(710);
  pane.scrollTop = 120;
  fireEvent.scroll(pane);
  expect(screen.getByText("回到底部")).toBeVisible();
  v.rerender(<Fixture logs={make(241)} />);
  expect(pane.scrollTop).toBe(120);
  expect(ids().at(-1)).toBe(240);
});

it("re-centers the only matching row on Enter even after reading nearby lines", () => {
  render(<Fixture logs={make(260)} />);
  fill("警告");
  const pane = screen.getByRole("log");
  const active = document.querySelector<HTMLElement>(".logline[aria-current]")!;
  Object.defineProperty(pane, "clientHeight", { value: 280 });
  vi.spyOn(active, "getBoundingClientRect").mockReturnValue({ top: -220, height: 40 } as DOMRect);
  pane.scrollTop = 400;
  fireEvent.keyDown(search(), { key: "Enter" });
  expect(pane.scrollTop).toBe(60);
});

it("can search before history settles and resets both query and snapshot on explicit reload or clear", () => {
  const clear = vi.fn(), reload = vi.fn();
  const view = render(<Fixture logs={[]} clear={clear} reload={reload} />);
  fill("警告");
  view.rerender(<Fixture logs={make(15)} clear={clear} reload={reload} />);
  expect(active()).toBe("3");
  expect(clear).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
  press("刷新历史");
  expect(reload).toHaveBeenCalledOnce();
  expect(search()).toHaveValue("");
  fill("警告");
  press("清空视图");
  expect(clear).toHaveBeenCalledOnce();
  expect(search()).toHaveValue("");
  expect(screen.getByText("暂停跟随")).toBeVisible();
});
