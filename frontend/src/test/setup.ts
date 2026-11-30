import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// 未开启 vitest globals 时 RTL 不会自动清理；显式清理避免 DOM 跨用例累积导致重复元素。
afterEach(() => {
  cleanup();
});
