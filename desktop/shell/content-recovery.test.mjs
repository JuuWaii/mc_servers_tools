// Offline regression. Compile the production policy and auth script without
// starting AppKit, WebKit, a game instance, or a daemon.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

test("content recovery rejects stale attempts and restricts identity, navigation and authorization", {
  skip: process.platform !== "darwin",
}, (t) => {
  const source = fs.readFileSync(new URL("./MC001Shell.swift", import.meta.url), "utf8");
  const policy = source.match(/\/\/ BEGIN ConsoleRecoveryPolicy[^\n]*\n([\s\S]+?)\/\/ END ConsoleRecoveryPolicy/)?.[1];
  const auth = source.match(/(func authInjectionJS\([\s\S]+?)\nfinal class AppDelegate/)?.[1];
  assert.ok(policy && auth);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-recovery-offline-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const check = path.join(tmp, "check.swift");
  fs.writeFileSync(check, "import Foundation\n" + policy + auth + String.raw`
var state = ConsoleRecoveryPolicy()
precondition(state.begin(visible: true, manual: false) == nil)
state.contentLost()
precondition(state.begin(visible: false, manual: false) == nil)
precondition(state.phase == .waiting)
precondition(state.begin(visible: true, manual: true) == nil)
let first = state.begin(visible: true, manual: false)!
precondition(state.begin(visible: true, manual: false) == nil)
state.suspend()
precondition(state.phase == .failed && !state.verified(first))
precondition(state.begin(visible: true, manual: false) == nil)
let retry = state.begin(visible: true, manual: true)!
state.failed(first)
precondition(state.phase == .checking(retry))
precondition(state.verified(retry))
state.completed(first)
precondition(state.phase == .loading(retry))
state.completed(retry)
precondition(state.phase == .ready)
state.failed(retry)
precondition(state.phase == .ready)
state.contentLost()
precondition(state.phase == .failed && state.begin(visible: true, manual: false) == nil)
let interruptedLoad = state.begin(visible: true, manual: true)!
precondition(state.verified(interruptedLoad))
state.contentLost()
state.completed(interruptedLoad)
precondition(state.phase == .failed)

let port = 35841
let app = ConsoleRecoveryPolicy.url(port: port)!
precondition(app.absoluteString == "http://127.0.0.1:35841/app/")
precondition(ConsoleRecoveryPolicy.url(port: 0) == nil && ConsoleRecoveryPolicy.url(port: 65536) == nil)
let navigation = state.begin(visible: true, manual: true)!
precondition(state.verified(navigation))
func permits(_ address: String, _ method: String = "GET", main: Bool = true) -> Bool {
    var request = URLRequest(url: URL(string: address)!)
    request.httpMethod = method
    return state.authorize(request, port: port, mainFrame: main)
}
precondition(!permits(app.absoluteString, "POST"))
precondition(!permits(app.absoluteString, main: false))
for denied in ["https://example.com/", "http://localhost:35841/app/", "http://127.0.0.1:35842/app/",
               "http://127.0.0.1:35841/api/v1/instances", app.absoluteString + "?replay=1",
               app.absoluteString + "#/instances", "http://user@127.0.0.1:35841/app/"] {
    precondition(!permits(denied))
}
precondition(permits(app.absoluteString))
precondition(!permits(app.absoluteString))
func response(_ url: URL, _ status: Int) -> HTTPURLResponse {
    HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
}
precondition(ConsoleRecoveryPolicy.accepts(response(app, 200), port: port))
precondition(!ConsoleRecoveryPolicy.accepts(response(app, 302), port: port))
precondition(!ConsoleRecoveryPolicy.accepts(response(app.appendingPathComponent("other"), 200), port: port))
let health = ConsoleRecoveryPolicy.url(port: port, path: "/health")!
let payload = Data(#"{"app":"mc001-backend","nonce":"original-owner"}"#.utf8)
precondition(ConsoleRecoveryPolicy.acceptsHealth(response(health, 200), data: payload, port: port, nonce: "original-owner"))
precondition(!ConsoleRecoveryPolicy.acceptsHealth(response(health, 200), data: payload, port: port, nonce: "replacement"))
precondition(!ConsoleRecoveryPolicy.acceptsHealth(response(health, 302), data: payload, port: port, nonce: "original-owner"))
precondition(!ConsoleRecoveryPolicy.acceptsHealth(response(app, 200), data: payload, port: port, nonce: "original-owner"))
precondition(!ConsoleRecoveryPolicy.acceptsHealth(response(health, 200), data: nil, port: port, nonce: "original-owner"))
let retiredPage = ConsolePageLifetime()
retiredPage.invalidate()
let newPage = ConsolePageLifetime()
precondition(!retiredPage.isCurrent && newPage.isCurrent)
print(authInjectionJS(token: "fresh-session-token", port: port))
`);
  const script = execFileSync("/usr/bin/xcrun", ["swift", check], { encoding: "utf8", timeout: 30_000 });

  function assignedHeader(page, target, change = null, existing = null) {
    const location = new URL(page);
    let header = null;
    const window = { fetch: (_input, init) => { header = init?.headers?.get("Authorization") ?? null; } };
    vm.runInNewContext(script, { window, location, Headers, URL });
    if (change) location.hash = change;
    window.fetch(target, existing ? { headers: new Headers({ Authorization: existing }) } : {});
    return header;
  }
  const app = "http://127.0.0.1:35841/app/";
  assert.equal(assignedHeader(app, "/api/v1/instances"), "Bearer fresh-session-token");
  assert.equal(assignedHeader(app, "/api/v1/watch/invitations"), "Bearer fresh-session-token");
  assert.equal(assignedHeader(app, "/api/v1/watch/invitations/abc"), "Bearer fresh-session-token");
  for (const target of ["/api/v1/watch/redeem", "/api/v1/watch/status", "/api/v1/watch/status?ignored=1",
    "/api/v1/watch/other", "/api/v1/auth/pair", "/app/assets/chunk.js", "/health"]) {
    assert.equal(assignedHeader(app, target), null, target);
  }
  for (const fragment of ["#watch", "#get-pack", "#check-pack", "#check-pack?invalid"]) {
    assert.equal(assignedHeader(app + fragment, "/api/v1/instances"), null);
    assert.equal(assignedHeader(app, "/api/v1/instances", fragment), null);
  }
  assert.equal(assignedHeader(app, "/api/v1/watch/invitations", "#watch"), null);
  assert.equal(assignedHeader(app, "/api/v1/watch/status", "#watch", "Bearer visitor"), "Bearer visitor");
  assert.equal(assignedHeader(app, "/api/v1/instances", null, "Bearer paired"), "Bearer paired");
  assert.equal(assignedHeader(app, "https://example.com/"), null);
  assert.equal(assignedHeader("http://127.0.0.1:35842/app/", "/api/v1/instances"), null);
  assert.equal(assignedHeader("http://localhost:35841/app/", "/api/v1/instances"), null);
  assert.equal(assignedHeader("http://127.0.0.1:35841/health", "/api/v1/instances"), null);
});
