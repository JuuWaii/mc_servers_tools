import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MetricValue, StatusPill, formatMetric } from "./primitives";

describe("MetricValue 数据真实性规则", () => {
  it("null 指标显示「暂无数据」而不是 0", () => {
    render(<MetricValue label="TPS" metric={{ value: null, reason: "no-source" }} />);
    expect(screen.getByText("暂无数据")).toBeInTheDocument();
    expect(screen.getByText("服务端未提供")).toBeInTheDocument();
    expect(screen.queryByText("0")).toBeNull();
  });

  it("undefined 同样显示暂无数据", () => {
    render(<MetricValue label="CPU" metric={{ value: undefined }} />);
    expect(screen.getByText("暂无数据")).toBeInTheDocument();
  });

  it("真实值按单位格式化", () => {
    render(<MetricValue label="CPU" metric={{ value: 12.44, unit: "%", digits: 1 }} />);
    expect(screen.getByText("12.4 %")).toBeInTheDocument();
  });

  it("formatMetric 对非有限数不输出误导值", () => {
    expect(formatMetric({ value: Number.NaN })).toBe("暂无数据");
    expect(formatMetric({ value: 0, unit: "ms" })).toBe("0 ms");
  });
});

describe("StatusPill 不只靠颜色", () => {
  it("始终渲染中文状态文字", () => {
    render(<StatusPill state="crashed" reason="exit code 1" />);
    expect(screen.getByText("已崩溃")).toBeInTheDocument();
  });
});
