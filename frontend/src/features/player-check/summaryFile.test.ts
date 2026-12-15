import { afterEach, expect, it, vi } from "vitest";
import { isSummaryDownload, saveReportText } from "./summaryFile";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("permits only the active TXT link, not identical copies, edited links or reuse", () => {
  vi.useFakeTimers();
  const revoke = vi.fn(), create = vi.fn(() => "blob:null/offline-summary");
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  const calls: HTMLAnchorElement[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function(this: HTMLAnchorElement) {
    calls.push(this);
    expect(isSummaryDownload(this)).toBe(true);
    expect(isSummaryDownload(this.cloneNode(true) as Element)).toBe(false);
    this.download = "bad.txt";
    expect(isSummaryDownload(this)).toBe(false);
    this.download = "BlockIsle-Check.txt";
    this.href = "blob:null/another";
    expect(isSummaryDownload(this)).toBe(false);
    this.href = "https://example.invalid/";
    expect(isSummaryDownload(this)).toBe(false);
    this.href = "blob:null/offline-summary";
  });
  saveReportText("方屿模组核对");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.isConnected).toBe(false);
  expect(isSummaryDownload(calls[0]!)).toBe(false);
  expect(create).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(15000);
  expect(revoke).toHaveBeenCalledWith("blob:null/offline-summary");
});

it("removes permission and the link even when a browser refuses the click", () => {
  vi.useFakeTimers();
  const revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: () => "blob:null/draft", revokeObjectURL: revoke });
  let attempted!: HTMLAnchorElement;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function(this: HTMLAnchorElement) {
    attempted = this;
    throw new Error("blocked");
  });
  expect(() => saveReportText("test")).toThrow("blocked");
  expect(isSummaryDownload(attempted)).toBe(false);
  expect(attempted.isConnected).toBe(false);
  vi.advanceTimersByTime(15000);
  expect(revoke).toHaveBeenCalledWith("blob:null/draft");
});
