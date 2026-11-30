import { describe, expect, it } from "vitest";
import { parseSseBuffer } from "./sse";

describe("parseSseBuffer", () => {
  it("解析 id/event/data 与空行分隔", () => {
    const parsed = parseSseBuffer("id: 3\nevent: instance.state\ndata: {\"a\":1}\n\n");
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]).toEqual({ id: "3", event: "instance.state", data: '{"a":1}' });
    expect(parsed.rest).toBe("");
  });

  it("跨 chunk 边界保留未完成事件", () => {
    const first = parseSseBuffer("id: 1\nevent: log.line\ndata: {\"line\":\"he");
    expect(first.messages).toHaveLength(0);
    expect(first.rest.length).toBeGreaterThan(0);
    const second = parseSseBuffer(`${first.rest}llo\"}\n\n`);
    expect(second.messages).toHaveLength(1);
    expect(second.messages[0]?.data).toBe('{"line":"hello"}');
  });

  it("处理 CRLF、多行 data 与心跳注释", () => {
    const raw = ": ping\r\n\r\nid: 9\r\nevent: x\r\ndata: line1\r\ndata: line2\r\n\r\n";
    const parsed = parseSseBuffer(raw);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]).toEqual({ id: "9", event: "x", data: "line1\nline2" });
  });

  it("忽略只有注释的块", () => {
    const parsed = parseSseBuffer(": connected\n\n: ping\n\n");
    expect(parsed.messages).toHaveLength(0);
  });

  it("stream.reset 事件保留 data 供回调解析", () => {
    const parsed = parseSseBuffer('id: 10\nevent: stream.reset\ndata: {"seq":10,"topic":"stream.reset","firstSeq":11}\n\n');
    expect(parsed.messages[0]?.event).toBe("stream.reset");
    expect(JSON.parse(parsed.messages[0]?.data ?? "{}").firstSeq).toBe(11);
  });
});
