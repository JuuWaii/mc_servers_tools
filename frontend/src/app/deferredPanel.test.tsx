import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { deferredPanel } from "./deferredPanel";

it("shares a warm-up with navigation and renders only the current instance", async () => {
  const content = ({ id }: { id: string }) => <p>{id}</p>;
  let finish!: (value: typeof content) => void;
  const load = vi.fn(() => new Promise<typeof content>(resolve => { finish = resolve; }));
  const Panel = deferredPanel(load);
  const waiting = Panel.preload();
  const view = render(<Panel id="first" />);
  view.rerender(<Panel id="second" />);
  expect(load).toHaveBeenCalledOnce();
  await act(async () => { finish(content); await waiting; });
  expect(screen.getByText("second")).toBeVisible();
  expect(screen.queryByText("first")).toBeNull();
  view.unmount();
  render(<Panel id="third" />);
  expect(screen.getByText("third")).toBeVisible();
  expect(load).toHaveBeenCalledOnce();
});

it("recovers a failed page without reloading the shell or resetting a draft", async () => {
  const user = userEvent.setup();
  const load = vi.fn(async () => () => <p>操作页面</p>).mockRejectedValueOnce(new Error("offline"));
  const Panel = deferredPanel(load);
  render(<><input defaultValue="未保存" /><Panel /></>);
  await user.click(await screen.findByRole("button", { name: "重新加载此页" }));
  expect(await screen.findByText("操作页面")).toBeVisible();
  expect(screen.getByRole("textbox")).toHaveValue("未保存");
  expect(load).toHaveBeenCalledTimes(2);
});

it("loads a persistent page only on entry and retains its draft until the session changes", async () => {
  const content = ({ active }: { active: boolean }) => <input hidden={!active} aria-label="查询" />;
  let finish!: (value: typeof content) => void;
  const load = vi.fn(() => new Promise<typeof content>(resolve => { finish = resolve; }));
  const Page = deferredPanel(load, props => props.active);
  const view = render(<Page active={false} />);
  expect(load).not.toHaveBeenCalled();
  expect(view.container).toBeEmptyDOMElement();
  view.rerender(<Page active />);
  expect(load).toHaveBeenCalledOnce();
  view.rerender(<Page active={false} />);
  await act(async () => { finish(content); await Page.preload(); });
  expect(view.container).toBeEmptyDOMElement();
  view.rerender(<Page active />);
  const query = await screen.findByRole("textbox");
  await userEvent.setup().type(query, "Fabric");
  view.rerender(<Page active={false} />);
  expect(query).not.toBeVisible();
  view.rerender(<Page active />);
  expect(screen.getByRole("textbox")).toHaveValue("Fabric");
  view.rerender(<Page key="other-session" active={false} />);
  expect(view.container).toBeEmptyDOMElement();
  view.rerender(<Page key="other-session" active />);
  expect(await screen.findByRole("textbox")).toHaveValue("");
  expect(load).toHaveBeenCalledOnce();
});
