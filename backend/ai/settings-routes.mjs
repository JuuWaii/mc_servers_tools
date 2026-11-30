import { AiSettingsError, getAiProviderSettings } from "./provider-settings.mjs";

export async function handleAiSettings({ path, req, res, session, config, services, read, send, requestId }) {
  const testPath = path === "/api/v1/ai/settings/test";
  if (!testPath && path !== "/api/v1/ai/settings") return false;
  try {
    const { origin, forwarded } = req.headers ?? {};
    const port = req.socket?.localPort;
    const localOrigin = !origin || [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`].includes(origin);
    if (session?.clientName !== "static-local" || !session.sessionId?.startsWith("sid_") ||
        session.instanceIds !== null || !session.scopes?.includes("admin") ||
        req.socket?.remoteAddress !== "127.0.0.1" || !localOrigin || forwarded !== undefined ||
        Object.keys(req.headers ?? {}).some(name => name.startsWith("x-forwarded-"))) {
      throw new AiSettingsError(403, "AI_SETTINGS_LOCAL_ADMIN_REQUIRED", "请在这台电脑的控制台用本机管理员会话管理 AI 设置。");
    }
    const settings = getAiProviderSettings(config, services);
    if (!settings) throw new AiSettingsError(503, "AI_SETTINGS_UNAVAILABLE", "本机 AI 设置暂不可用。");
    if (!testPath && req.method === "GET") {
      const data = settings.status();
      res.setHeader?.("etag", data.etag);
      send(res, 200, data);
      return true;
    }
    if (!testPath && req.method === "PUT") {
      const body = await read(req);
      const next = settings.save(body, req.headers["if-match"]);
      res.setHeader?.("etag", next.etag);
      try {
        if (next.etag !== req.headers["if-match"]) services.audit?.append?.({
          actor: session.actor, requestId, action: "ai.provider.settings.update",
          detail: { provider: next.provider, enabled: next.enabled, credential: next.credential },
        });
      } catch { /* settings have already been committed */ }
      send(res, 200, next);
      return true;
    }
    if (testPath && req.method === "POST") {
      const body = await read(req);
      const controller = new AbortController();
      const onClose = () => controller.abort();
      res.once("close", onClose);
      try {
        if (res.destroyed) onClose();
        const result = await settings.testConnection({
          ifMatch: req.headers["if-match"], confirmed: body?.confirmOutbound, signal: controller.signal,
        });
        if (!res.destroyed) send(res, 200, result);
      } finally {
        res.off("close", onClose);
      }
      return true;
    }
    throw new AiSettingsError(405, "METHOD_NOT_ALLOWED", "该接口不支持此请求方法。");
  } catch (error) {
    if (!res.destroyed) {
      const status = error instanceof AiSettingsError ? error.status
        : error?.status === 413 || error?.code === "BODY_TOO_LARGE" ? 413
        : error?.status === 400 || error?.code === "BAD_BODY" ? 400 : 503;
      const code = error instanceof AiSettingsError ? error.code : status === 413 ? "BODY_TOO_LARGE"
        : status === 400 ? "BAD_REQUEST" : "AI_SETTINGS_UNAVAILABLE";
      const message = error instanceof AiSettingsError ? error.message : status === 413 ? "请求内容过大。"
        : status === 400 ? "请求内容有误。" : "本机 AI 设置暂不可用。";
      send(res, status, { error: { code, message } });
    }
    return true;
  }
}
