/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { type ISearchResults } from "matrix-js-sdk/src/matrix";

import EventIndexPeg from "./EventIndexPeg";
import { SearchScope, type ISeshatSearchResults } from "../Searching";
import SettingsStore from "../settings/SettingsStore";
import { SettingLevel } from "../settings/SettingLevel";
import { hasActiveSearchFilters, type SearchFilters } from "../utils/SearchFilters";

/**
 * 本机事件索引（Seshat）的可用状态。
 *
 * 这些状态仅描述本机索引能力，不涉及服务端搜索：服务端搜索始终可用于明文（未加密）消息。
 */
export enum LocalIndexStatus {
    /** 当前平台不提供本地索引接口（例如浏览器 Web 构建）。 */
    Unsupported = "unsupported",
    /** 平台提供接口，但可选的本机索引组件未安装。 */
    NotInstalled = "not_installed",
    /** 用户已在设置中关闭加密消息的本地搜索。 */
    Disabled = "disabled",
    /** 索引初始化或打开失败。 */
    Error = "error",
    /** 平台支持且已启用，但索引实例尚未就绪（通常仍在初始化）。 */
    NotReady = "not_ready",
    /** 索引实例可用；仍可能在回填，由 {@link SearchCoverage.partial} 标识。 */
    Available = "available",
}

/**
 * 计算本机索引状态所需的快照。单独抽出以便在测试中不依赖真实平台即可计算状态。
 */
export interface LocalIndexSnapshot {
    /** 当前平台是否提供 getEventIndexingManager()。 */
    platformSupported: boolean;
    /** 本机索引组件是否已安装（EventIndexPeg.supportIsInstalled()）。 */
    supportInstalled: boolean;
    /**
     * EventIndexPeg.init() 是否已经完成平台支持检查。
     * 未完成时 supportInstalled 仍为默认值 false，不能据此判断为 NotInstalled。
     */
    supportCheckCompleted?: boolean;
    /** 是否已有可用的 EventIndex 实例。 */
    hasIndex: boolean;
    /** 索引初始化错误（EventIndexPeg.error）。 */
    error?: unknown;
    /** 设备级 enableEventIndexing 设置是否开启。 */
    indexingEnabled: boolean;
}

/**
 * 读取当前平台/用户的本地索引状态快照。
 */
export function readLocalIndexSnapshot(): LocalIndexSnapshot {
    return {
        platformSupported: EventIndexPeg.platformHasSupport(),
        supportInstalled: EventIndexPeg.supportIsInstalled(),
        supportCheckCompleted: EventIndexPeg.supportCheckCompleted(),
        hasIndex: EventIndexPeg.get() !== null,
        error: EventIndexPeg.error,
        indexingEnabled: SettingsStore.getValueAt(SettingLevel.DEVICE, "enableEventIndexing") !== false,
    };
}

/**
 * 根据快照得到本机索引状态。
 *
 * 只要有可用的 EventIndex 实例就视为可用（即使曾记录过陈旧错误）；否则先判断平台能力、
 * 支持检查是否完成、组件是否安装以及用户设置，最后才把初始化错误视为 Error，
 * 避免陈旧 error 覆盖 Disabled/NotInstalled 等更明确的状态。
 */
export function getLocalIndexStatus(snapshot: LocalIndexSnapshot): LocalIndexStatus {
    if (snapshot.hasIndex) return LocalIndexStatus.Available;
    if (!snapshot.platformSupported) return LocalIndexStatus.Unsupported;
    if (!snapshot.supportInstalled) {
        // init() 的平台支持检查尚未完成时，supportInstalled 仍是默认 false，不应误判为未安装
        return snapshot.supportCheckCompleted === false ? LocalIndexStatus.NotReady : LocalIndexStatus.NotInstalled;
    }
    if (!snapshot.indexingEnabled) return LocalIndexStatus.Disabled;
    if (snapshot.error) return LocalIndexStatus.Error;
    return LocalIndexStatus.NotReady;
}

/** 搜索结果来源。 */
export interface SearchResultSources {
    /** 服务端搜索，覆盖明文（未加密）消息。 */
    server: boolean;
    /** 本机加密索引（Seshat），覆盖本机已缓存的加密消息。 */
    local: boolean;
}

/**
 * 根据搜索结果中记录的查询信息判断这次搜索实际使用的来源。
 *
 * - 仅服务端：只存在 `_query`（serverSideSearchProcess，包含无本地索引时的回退）；
 * - 仅本机：只存在 `seshatQuery`（加密房间内的 localSearchProcess）；
 * - 两者合并：`_query` 与 `seshatQuery` 同时存在（all-rooms 的 combinedSearch）。
 *
 * 无法从结果中判断来源时返回 null（例如尚未完成或调用方自行构造的结果）。
 */
export function getSearchResultSources(results: ISearchResults | null | undefined): SearchResultSources | null {
    if (!results) return null;
    const hasLocal = (results as ISeshatSearchResults).seshatQuery !== undefined;
    const hasServer = results._query !== undefined;
    if (!hasLocal && !hasServer) return null;
    return { server: hasServer, local: hasLocal };
}

/** 搜索结果来源的展示类型。 */
export type SearchSourceKind = "server" | "local" | "both";

/**
 * 把来源布尔值归纳为便于 UI 渲染/测试的单个类型。
 */
export function getSearchSourceKind(sources: SearchResultSources | null): SearchSourceKind | null {
    if (!sources) return null;
    if (sources.server && sources.local) return "both";
    if (sources.local) return "local";
    if (sources.server) return "server";
    return null;
}

/**
 * 判断本次搜索是否包含“筛选条件不生效”的本地加密索引结果。
 *
 * 本机 Seshat 索引不支持 sender/msgtypes/origin_server_ts 筛选，因此当筛选条件激活且：
 * - 结果同时包含本地索引来源（combinedSearch 或加密房间的 localSearchProcess），或
 * - 当前是在加密房间内做房间范围搜索（筛选无法作用于加密消息），
 * 返回 true，UI 需要明确提示并避免把混合计数当作筛选后的总数。
 */
export function areLocalSearchResultsUnfiltered({
    filters,
    scope,
    isRoomEncrypted,
    results,
}: {
    filters: SearchFilters;
    scope: SearchScope;
    isRoomEncrypted?: boolean | null;
    results?: ISearchResults | null;
}): boolean {
    if (!hasActiveSearchFilters(filters)) return false;
    const sources = getSearchResultSources(results);
    if (sources?.local === true) return true;
    return scope === SearchScope.Room && isRoomEncrypted === true;
}

/** 一次搜索的覆盖范围与状态。 */
export interface SearchCoverage {
    /** 本机索引状态。 */
    status: LocalIndexStatus;
    /** 加密房间是否在本次搜索范围内（所有房间搜索，或当前搜索的房间本身加密）。 */
    includesEncryptedRooms: boolean;
    /** 加密房间内容目前是否能被本机索引搜索到（索引可用即算，可能仍不完整）。 */
    encryptedRoomsSearchable: boolean;
    /** 本机索引仍在回填/缺少本次范围的历史，结果可能不完整。 */
    partial: boolean;
    /** 实际搜索结果来源；结果尚未解析或无法判断时为 null。 */
    sources: SearchResultSources | null;
}

export interface SearchCoverageInput {
    snapshot: LocalIndexSnapshot;
    scope?: SearchScope;
    isRoomEncrypted?: boolean | null;
    /**
     * 所有房间搜索范围内是否已知包含加密房间。
     * 省略时按“可能存在加密房间”处理；false 表示已确认范围内没有加密房间。
     */
    hasEncryptedRooms?: boolean;
    /** 本次搜索范围内索引是否仍缺少历史（由 crawlingRooms/isRoomIndexed 得出）。 */
    indexIncomplete?: boolean;
    results?: ISearchResults | null;
}

/**
 * 汇总一次搜索的覆盖来源与限制。
 */
export function getSearchCoverage({
    snapshot,
    scope,
    isRoomEncrypted,
    hasEncryptedRooms,
    indexIncomplete,
    results,
}: SearchCoverageInput): SearchCoverage {
    const status = getLocalIndexStatus(snapshot);
    const includesEncryptedRooms = scope === SearchScope.All ? hasEncryptedRooms !== false : isRoomEncrypted === true;
    const encryptedRoomsSearchable = status === LocalIndexStatus.Available;

    return {
        status,
        includesEncryptedRooms,
        encryptedRoomsSearchable,
        partial: indexIncomplete === true && encryptedRoomsSearchable,
        sources: getSearchResultSources(results),
    };
}

/**
 * 搜索范围内包含加密房间，但本机索引不可用，因此加密内容无法被搜索。
 * 用于在空结果时给出诚实解释，避免用户把“搜不到”误认为“没有历史”。
 */
export function hasUnsearchableEncryptedRooms(
    coverage: Pick<SearchCoverage, "includesEncryptedRooms" | "encryptedRoomsSearchable">,
): boolean {
    return coverage.includesEncryptedRooms && !coverage.encryptedRoomsSearchable;
}

/** 空结果时解释加密消息为何未出现的原因，避免把“尚未就绪/已关闭/出错”都说成“无法搜索”。 */
export type EmptyEncryptedSearchReason = "unavailable" | "not_ready" | "disabled" | "error";

export function getEmptyEncryptedSearchReason(
    coverage: Pick<SearchCoverage, "status" | "includesEncryptedRooms" | "encryptedRoomsSearchable">,
): EmptyEncryptedSearchReason | null {
    if (!coverage.includesEncryptedRooms || coverage.encryptedRoomsSearchable) return null;
    switch (coverage.status) {
        case LocalIndexStatus.NotReady:
            return "not_ready";
        case LocalIndexStatus.Disabled:
            return "disabled";
        case LocalIndexStatus.Error:
            return "error";
        default:
            return "unavailable";
    }
}

/**
 * 判断本机索引是否仍缺少与本次搜索范围相关的历史。
 *
 * - 房间搜索：该房间仍有待处理的 crawler checkpoint，或 crawler 仍有其他未完成工作时该房间
 *   在索引中没有任何事件（isRoomIndexed 为 false）。
 * - 所有房间搜索：只要还有任何房间待爬取即视为不完整。
 * - 无法确定房间（roomId 未解析）时回退到全局检查。
 */
export function isIndexIncompleteForSearch({
    scope,
    roomId,
    crawlingRooms,
    roomIndexed,
}: {
    scope?: SearchScope;
    roomId?: string;
    crawlingRooms: ReadonlySet<string>;
    roomIndexed?: boolean;
}): boolean {
    const roomScoped = scope === SearchScope.Room && roomId !== undefined;
    if (!roomScoped) return crawlingRooms.size > 0;
    if (crawlingRooms.has(roomId)) return true;
    if (crawlingRooms.size === 0) return false;
    return roomIndexed === false;
}
