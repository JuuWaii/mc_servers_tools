import { describe, expect, it } from "vitest";
import { parseHash, routeToHash } from "./router";

describe("hash 路由", () => {
  it("默认到实例概览", () => {
    expect(parseHash("")).toEqual({ kind: "instances" });
    expect(parseHash("#/")).toEqual({ kind: "instances" });
  });

  it("解析实例页签并拒绝未知页签", () => {
    expect(parseHash("#/instance/abc/console")).toEqual({ kind: "instance", id: "abc", tab: "console" });
    expect(parseHash("#/instance/abc/unknown-tab")).toEqual({ kind: "instance", id: "abc", tab: "overview" });
  });

  it("编码后的实例 ID 可往返", () => {
    const route = { kind: "instance", id: "id/with space", tab: "config" } as const;
    const hash = routeToHash(route);
    expect(parseHash(hash)).toEqual({ kind: "instance", id: "id/with space", tab: "config" });
  });

  it("实例深链接按页签定位章节、任务和日志行", () => {
    const task = "019b2084-393e-7283-ac30-b64bdc3cfa01";
    const routes = [
      { kind: "instance", id: "abc", tab: "overview", focus: { kind: "prepare" } },
      { kind: "instance", id: "abc", tab: "overview", focus: { kind: "core" } },
      { kind: "instance", id: "abc", tab: "overview", focus: { kind: "java" } },
      { kind: "instance", id: "abc", tab: "overview", focus: { kind: "client" } },
      { kind: "instance", id: "abc", tab: "overview", focus: { kind: "memory" } },
      { kind: "instance", id: "abc", tab: "console", focus: { kind: "players" } },
      { kind: "instance", id: "abc", tab: "console", focus: { kind: "log", seq: 129 } },
      { kind: "instance", id: "abc", tab: "tasks", focus: { kind: "task", id: task } },
    ] as const;
    for (const route of routes) expect(parseHash(routeToHash(route))).toEqual(route);
    expect(parseHash("#/instance/abc/console/logs/0")).toEqual({ kind: "instance", id: "abc", tab: "console", focus: { kind: "logs" } });
    expect(parseHash("#/instance/abc/tasks/invalid")).toEqual({ kind: "instance", id: "abc", tab: "tasks" });
    expect(parseHash("#/instance/%invalid/tasks")).toEqual({ kind: "instances" });
  });

  it("下载中心固定入口不接受外部参数", () => {
    expect(routeToHash({ kind: "transfers" })).toBe("#/transfers");
    expect(parseHash("#/transfers")).toEqual({ kind: "transfers" });
    expect(parseHash("#/transfers?target=anything")).toEqual({ kind: "transfers" });
  });

  it("资源库与设置", () => {
    expect(parseHash("#/library/runtimes")).toEqual({ kind: "library", section: "runtimes" });
    expect(parseHash("#/settings")).toEqual({ kind: "settings" });
  });

  it("资源市场深链定位自定义核心与实例", () => {
    const route = { kind: "marketplace", custom: { kind: "core", instanceId: "019b2084-393e-7283-ac30-b64bdc3cfa01" } } as const;
    expect(routeToHash(route)).toBe("#/marketplace?source=custom&kind=core&instanceId=019b2084-393e-7283-ac30-b64bdc3cfa01");
    expect(parseHash(routeToHash(route))).toEqual(route);
    expect(parseHash("#/marketplace?source=custom&kind=invalid")).toEqual({ kind: "marketplace" });
  });
});
