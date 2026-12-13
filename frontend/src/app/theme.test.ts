import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useTheme } from "./theme";

it("applies system changes without rerendering the shell and unsubscribes for fixed themes", () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  const remove = vi.spyOn(media, "removeEventListener");
  vi.stubGlobal("matchMedia", () => media);
  try {
    const render = vi.fn(useTheme);
    const view = renderHook(render);
    expect(document.documentElement.dataset.theme).toBe("dark");
    media.matches = false;
    act(() => { media.dispatchEvent(new Event("change")); });
    expect(document.documentElement.style.colorScheme).toBe("light");
    expect(render).toHaveBeenCalledOnce();
    act(() => view.result.current.setChoice("dark"));
    expect(remove).toHaveBeenCalledWith("change", expect.any(Function));
    act(() => { media.dispatchEvent(new Event("change")); });
    expect(document.documentElement.dataset.theme).toBe("dark");
    view.unmount();
  } finally {
    vi.unstubAllGlobals();
    localStorage.removeItem("mc001.theme");
    document.documentElement.style.removeProperty("color-scheme");
    delete document.documentElement.dataset.theme;
  }
});
