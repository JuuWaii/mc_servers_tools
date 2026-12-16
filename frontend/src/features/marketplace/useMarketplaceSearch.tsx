import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError, isRateLimited, isUnauthorized, NetworkError } from "../../api/errors";
import type { InstanceDetail, InstanceSummary } from "../../api/types";
import { Banner, Button, Spinner } from "../../components/primitives";
import { BlockedCatalog, cooldown, metadataProblem, modrinthDetails, rememberWait, retryTime, useMarketplaceWait } from "./catalogWait";
import { selectRelease } from "./releaseSelection";
import type { MarketplaceHit, MarketplaceSearch, MarketplaceSearchResponse } from "./types";

type Target = InstanceDetail | InstanceSummary;
type Page = { request: MarketplaceSearch; data: MarketplaceSearchResponse; verified: Set<MarketplaceHit> };

function partialIssue(data: MarketplaceSearchResponse, request: MarketplaceSearch) {
  if (!request.verifyRelease || request.kind === "modpack" || data.source !== "modrinth" ||
      data.incomplete !== true || data.incompatibility) return null;
  return modrinthDetails(data.verificationIssue);
}

export function PartialFeedback({ data, request }: Pick<Page, "data" | "request">) {
  const issue = partialIssue(data, request);
  return issue ? <>未能读取部分项目的{issue.step}。{issue.hint}</> : null;
}
type Read = { action: "search" | "next" | "previous" | "check"; request: MarketplaceSearch };
type State = {
  pages: Page[];
  previous: number[];
  pending?: Read;
  failure?: { message: string; read?: Read };
};
const empty: State = { pages: [], previous: [] };
const changed = "目标实例有变更，请重新搜索。";
function platform(target: Target) {
  const core = typeof target.core === "string" ? target.core : target.core.type;
  const loader = ("loader" in target ? target.loader : null) ?? (typeof target.core === "string" ? null : target.core.loader);
  return { core, loader: (loader ?? core).replace(/-loader$/, "") };
}

function sameTarget(data: MarketplaceSearchResponse, target?: Target) {
  if (!target) return data.target == null;
  const { core, loader } = platform(target);
  return data.target?.id === target.id && data.target.gameVersion === target.mcVersion &&
    data.target.core === core && data.target.loader === loader &&
    (data.target.state === undefined || data.target.state === target.state);
}

// Verified searches must at least pin a release, including on older servers
// which return a version ID without a list of selectable releases.
function hasRelease(item: MarketplaceHit, request: MarketplaceSearch): boolean {
  if (!request.verifyRelease || request.kind === "modpack") return true;
  if (item.serverSide === "unsupported" || typeof item.id !== "string" || !/^[a-zA-Z0-9]{8}$/.test(item.id) ||
      typeof item.compatibleVersionId !== "string" || !/^[a-zA-Z0-9]{8}$/.test(item.compatibleVersionId)) return false;
  try { selectRelease(item, request.kind); return true; } catch { return false; }
}

function commit(state: State, read: Read, data: MarketplaceSearchResponse, append: boolean): State {
  const { action, request } = read;
  const results = data.incompatibility ? [] : [...new Map(data.results.map(hit => [hit.id, hit])).values()];
  const verified = new Set(results.filter(hit => hasRelease(hit, request)));
  const incomplete = data.incomplete || verified.size !== results.length;
  const page = { request, verified, data: { ...data, canInstall: data.canInstall === true, results, incomplete, offset: request.offset ?? 0 } };
  const last = state.pages.at(-1);
  if (!last || action === "search" || data.incompatibility) return { pages: [page], previous: [] };
  if (!append) {
    const previous = action === "next" ? [...state.previous, last.data.offset]
      : action === "previous" ? state.previous.slice(0, -1) : state.previous;
    return { pages: [page], previous };
  }
  // Replace the checked page, including removals. A project moving between
  // pages must not leave behind an older selectable release or permission.
  const incoming = new Set(results.map(hit => hit.id));
  const pages = state.pages.map(old => {
    if (old.data.offset === page.data.offset) return page;
    const keep = old.data.results.filter(hit => !incoming.has(hit.id));
    if (keep.length === old.data.results.length && page.data.canInstall) return old;
    return {
      request: old.request, verified: new Set(keep.filter(hit => old.verified.has(hit))),
      data: { ...old.data, canInstall: old.data.canInstall && page.data.canInstall, results: keep },
    };
  });
  if (action === "next") pages.push(page);
  return { pages, previous: [] };
}

function nextPage(page?: Page) {
  if (!page || page.data.incompatibility) return null;
  const { data, request } = page;
  const next = data.nextOffset === undefined && !request.verifyRelease && data.offset + data.limit < data.totalHits
    ? data.offset + data.limit : data.nextOffset;
  return next != null && Number.isSafeInteger(next) && next > data.offset && next <= 1000 ? next : null;
}

function throttled(error: ApiError) {
  return isRateLimited(error) || error.code === "RATE_LIMIT" || error.code === "RATE_LIMITED";
}

function problem(error: unknown) {
  const info = metadataProblem(error);
  if (info) return "Modrinth · 未能读取" + info.step + "。" + info.hint;
  if (error instanceof NetworkError) return "无法连接管理器，请检查连接后重试。";
  if (error instanceof ApiError) {
    if (throttled(error)) return "请求过于频繁，请稍后重试。";
    if (error.code === "TIMEOUT" || error.status === 408 || error.status === 504) return "查询 Modrinth 超时，请检查网络后重试。";
    // Older backends collapse release throttling into a generic 502. Keep
    // the known public hint for display only, never echo arbitrary errors.
    if (error.code === "MARKETPLACE_RELEASES_UNAVAILABLE") return error.message === "来源暂时限流，请稍后重试"
      ? "来源暂时限流，请稍后重试。" : "暂时无法核对兼容发行文件，请稍后重试。";
    if (error.code === "HTTP_ERROR" && error.message === "HTTP 429") return "来源暂时限流，请稍后重试。";
    if (error.code === "NETWORK_ERROR" || error.code === "DNS_FAILED") return "连接 Modrinth 失败，请检查网络后重试。";
    if (error.status === 400) return "搜索条件无效，请检查关键词和筛选条件。";
  }
  return "暂时无法获取 Modrinth 搜索结果，请稍后重试。";
}

// No effect issues a search. The failed request owns its exact cursor;
// pagination and install permissions advance only after a matching reply.
export function useMarketplaceSearch(api: ApiClient, target: Target | undefined, scope: string, append = false) {
  const [state, setState] = useState<State>(empty);
  const current = useRef<AbortController | null>(null);
  const cancel = useCallback(() => {
    current.current?.abort();
    current.current = null;
  }, []);
  const until = useMarketplaceWait(api);
  const clear = useCallback(() => {
    cancel();
    setState(empty);
  }, [cancel]);
  const denied = useCallback(() => {
    cancel();
    setState({ ...empty, failure: { message: "当前会话无权访问，请检查登录状态和实例权限后重新搜索。" } });
  }, [cancel]);
  const identity = target && JSON.stringify([target.id, target.mcVersion, target.state, platform(target),
    "coreVersion" in target ? target.coreVersion : target.core.version,
    "loaderVersion" in target ? target.loaderVersion : target.core.loaderVersion]);
  useLayoutEffect(() => {
    clear();
    return cancel;
  }, [api, identity, scope, clear, cancel]);
  async function load(read: Read) {
    if (current.current) return;
    if (cooldown(api)) return;
    const controller = new AbortController();
    current.current = controller;
    const prior = state;
    setState({ ...prior, pending: read, failure: undefined });
    const { request } = read;
    try {
      const data = await api.searchMarketplace(request, controller.signal);
      if (current.current !== controller) return;
      if (!sameTarget(data, target) || data.kind !== request.kind || (data.source !== undefined && data.source !== "modrinth") ||
          (data.offset ?? 0) !== (request.offset ?? 0)) {
        setState({ ...empty, failure: { message: changed } });
        return;
      }
      const issue = partialIssue(data, request);
      if (issue) rememberWait(api, new BlockedCatalog(issue));
      setState(commit(prior, read, data, append));
    } catch (error) {
      if (current.current !== controller) return;
      rememberWait(api, error);
      if (isUnauthorized(error)) return denied();
      if (error instanceof ApiError && error.code === "AUTH_RATE_LIMITED") {
        setState({ ...empty, failure: { message: "登录请求过于频繁，请稍后重新搜索。" } });
        return;
      }
      if (error instanceof ApiError && error.status === 404 && !metadataProblem(error)) {
        setState({ ...empty, failure: { message: "找不到目标实例或搜索服务，请刷新后重新搜索。" } });
        return;
      }
      setState({ ...prior, failure: { read, message: problem(error) } });
    } finally {
      if (current.current === controller) current.current = null;
    }
  }
  const page = state.pages.at(-1);
  const next = nextPage(page);
  const previous = state.previous.at(-1);
  const busy = !!state.pending || !!until;
  const invalidated = !!state.pending || state.failure?.read?.action === "check" || state.failure?.read?.action === "search";
  // A cooldown disables new reads but must not unmount a failed plan and
  // silently reload another version as soon as the wait has expired.
  const locked = invalidated || !!until;
  return {
    ...state, page, busy, locked, invalidated, clear, denied, until,
    search: (request: MarketplaceSearch) => load({ action: "search", request }),
    next: page && next !== null ? () => load({ action: "next", request: { ...page.request, offset: next } }) : null,
    back: page && previous !== undefined ? () => load({ action: "previous", request: { ...page.request, offset: previous } }) : null,
    check: (request: MarketplaceSearch) => load({ action: "check", request }),
    retry: () => state.failure?.read && load(state.failure.read),
  };
}

export function SearchFeedback({ search, label }: { search: ReturnType<typeof useMarketplaceSearch>; label: string }) {
  const { pending, failure, until } = search;
  const actions = { search: "重试", next: "重试下一页", previous: "重试上一页", check: "重试本页" };
  if (pending) return <Spinner label={({ search: label, next: "正在加载下一页", previous: "正在加载上一页", check: "正在重新核对发行文件" })[pending.action]} />;
  if (!failure && !until) return null;
  const page = failure?.read?.action === "check" && search.pages.length > 1
    ? search.pages.findIndex(p => p.request === failure.read?.request) + 1 : 0;
  return <Banner tone="warning" role="alert">
    <span>{page > 0 && "第 " + page + " 页核对失败。"}{failure?.message}{until > 0 && " " + retryTime(until)}</span>
    {failure?.read && <Button disabled={search.busy} onClick={search.retry}>{actions[failure.read.action]}</Button>}
  </Banner>;
}
