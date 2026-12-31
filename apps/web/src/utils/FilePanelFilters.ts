/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { EventType, MsgType, type MatrixEvent } from "matrix-js-sdk/src/matrix";

/** 文件面板的类型分类。 */
export const FILE_PANEL_CATEGORIES = ["all", "file", "image", "video", "audio"] as const;

/** 文件面板可用的类型分类。 */
export type FilePanelCategory = (typeof FILE_PANEL_CATEGORIES)[number];

/** 文件面板的本地筛选条件。 */
export interface FilePanelFilterState {
    /** 按文件名搜索的原始输入；匹配时会 trim 并忽略大小写。 */
    query: string;
    /** 文件类型分类。 */
    category: FilePanelCategory;
    /** 发送者 Matrix 用户 ID；null 表示不按发送者筛选。 */
    senderId: string | null;
    /** 起始日期（本地日期，YYYY-MM-DD，包含当天）；null 表示不限。 */
    fromDate: string | null;
    /** 结束日期（本地日期，YYYY-MM-DD，包含当天）；null 表示不限。 */
    toDate: string | null;
}

/** 默认（未筛选）状态。 */
export const DEFAULT_FILE_PANEL_FILTERS: Readonly<FilePanelFilterState> = Object.freeze({
    query: "",
    category: "all",
    senderId: null,
    fromDate: null,
    toDate: null,
});

/** 文件事件的可用性，用于区分可搜索与不可用/未解密项。 */
export type FileEventAvailability = "available" | "decrypting" | "undecrypted" | "failed";

/** 从事件中提取出的、仅依赖本地可见信息的文件元数据。 */
export interface FileEventInfo {
    senderId: string | null;
    timestamp: number | null;
    /** 文件类型分类；非文件消息或尚未解密时为 null。 */
    category: Exclude<FilePanelCategory, "all"> | null;
    /** 已解密且可见的文件名；不可用时为 null。 */
    filename: string | null;
    availability: FileEventAvailability;
    /** 是否可以作为“按文件名搜索”的匹配对象。 */
    searchableByName: boolean;
}

/** 发送者筛选项。 */
export interface FileSenderOption {
    userId: string;
    label: string;
}

/** 文件面板筛选栏状态（纯函数计算结果，便于单测）。 */
export interface FilePanelFilterStatus {
    /** 是否渲染筛选栏：有已加载文件或存在激活的筛选条件。 */
    showFilterBar: boolean;
    /** 当前需要展示的加载提示类型。 */
    loadingState: "files" | "older_files" | null;
    /** 是否展示结果计数。 */
    showResultCount: boolean;
    /** 计数是否为“已筛选 / 已加载”形式。 */
    resultCountFiltered: boolean;
    /** 是否提示还有更早的文件尚未加载（未筛选时）。 */
    showMoreFilesHint: boolean;
    /** 是否提示筛选只覆盖当前已加载的文件（已筛选时）。 */
    showLoadedOnlyHint: boolean;
    /** 是否提示本机加密索引仍在建立。 */
    showIndexIncompleteHint: boolean;
    /** 是否提示存在不能按文件名搜索的加密/不可用文件。 */
    showUnsearchableHint: boolean;
}

const FILE_MSGTYPE_TO_CATEGORY: Readonly<Record<string, Exclude<FilePanelCategory, "all">>> = {
    [MsgType.File]: "file",
    [MsgType.Image]: "image",
    [MsgType.Video]: "video",
    [MsgType.Audio]: "audio",
};

/** 去除首尾空白并转小写，用于文件名搜索。 */
export function normalizeFileQuery(query: string): string {
    return query.trim().toLowerCase();
}

/** 判断筛选条件中是否有任何激活项（空白搜索词不算）。 */
export function hasActiveFileFilters(filters: FilePanelFilterState): boolean {
    return (
        normalizeFileQuery(filters.query) !== "" ||
        filters.category !== "all" ||
        filters.senderId !== null ||
        filters.fromDate !== null ||
        filters.toDate !== null
    );
}

/**
 * 把 `<input type="date">` 的 YYYY-MM-DD 值解析为本地时间戳。
 * endOfDay 为 false 时返回当天 00:00:00.000，为 true 时返回当天 23:59:59.999。
 * 非法日期返回 null。
 */
export function parseLocalDateBoundary(value: string | null | undefined, endOfDay: boolean): number | null {
    if (!value) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!match) return null;

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const start = new Date(year, month - 1, day, 0, 0, 0, 0);
    if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
        return null;
    }
    if (!endOfDay) return start.getTime();

    const nextDay = new Date(year, month - 1, day + 1, 0, 0, 0, 0);
    return nextDay.getTime() - 1;
}

/** 读取事件本地可见的文件信息。E2EE 下只使用已解密内容，未解密/失败项不会被当作可搜索文件。 */
export function getFileEventInfo(event: MatrixEvent): FileEventInfo {
    const availability = getFileEventAvailability(event);
    const senderId = event.getSender() ?? null;
    const timestamp = typeof event.getTs() === "number" ? event.getTs() : null;

    if (availability !== "available") {
        return {
            senderId,
            timestamp,
            category: null,
            filename: null,
            availability,
            searchableByName: false,
        };
    }

    if (event.getType() !== EventType.RoomMessage) {
        return {
            senderId,
            timestamp,
            category: null,
            filename: null,
            availability,
            searchableByName: false,
        };
    }

    const content = event.getContent();
    const msgtype = typeof content.msgtype === "string" ? content.msgtype : undefined;
    const category = msgtype ? (FILE_MSGTYPE_TO_CATEGORY[msgtype] ?? null) : null;

    let filename: string | null = null;
    if (category) {
        if (typeof content.filename === "string" && content.filename.trim().length > 0) {
            filename = content.filename;
        } else if (typeof content.body === "string" && content.body.trim().length > 0) {
            filename = content.body;
        }
    }

    return {
        senderId,
        timestamp,
        category,
        filename,
        availability,
        searchableByName: category !== null && filename !== null,
    };
}

function getFileEventAvailability(event: MatrixEvent): FileEventAvailability {
    if (event.isBeingDecrypted()) return "decrypting";
    if (event.isDecryptionFailure()) return "failed";
    // 加密事件在解密完成前 getClearContent() 为 null；即使 getContent() 返回密文，也不能用来提取文件名。
    if (event.isEncrypted() && !event.getClearContent()) return "undecrypted";
    return "available";
}

/**
 * 判断单个事件是否满足筛选条件。
 * 没有任何激活筛选时始终返回 true，以保留文件面板原有的完整列表行为。
 */
export function matchesFileFilters(event: MatrixEvent, filters: FilePanelFilterState): boolean {
    if (!hasActiveFileFilters(filters)) return true;

    const info = getFileEventInfo(event);
    const senderId = filters.senderId;
    if (senderId !== null && info.senderId !== senderId) return false;

    const from = parseLocalDateBoundary(filters.fromDate, false);
    if (from !== null && (info.timestamp === null || info.timestamp < from)) return false;

    const to = parseLocalDateBoundary(filters.toDate, true);
    if (to !== null && (info.timestamp === null || info.timestamp > to)) return false;

    const query = normalizeFileQuery(filters.query);
    if (query !== "" || filters.category !== "all") {
        // 未解密、解密失败或无法识别类型的项不能伪装成可搜索/可分类。
        if (info.availability !== "available") return false;
        if (filters.category !== "all" && info.category !== filters.category) return false;
        if (query !== "" && (info.filename === null || !info.filename.toLowerCase().includes(query))) {
            return false;
        }
    }

    return true;
}

/** 过滤文件事件列表，保持原有顺序。 */
export function filterFileEvents(events: MatrixEvent[], filters: FilePanelFilterState): MatrixEvent[] {
    return events.filter((event) => matchesFileFilters(event, filters));
}

/** 收集已加载事件中的发送者选项，去重并稳定排序。 */
export function getFileSenderOptions(events: MatrixEvent[]): FileSenderOption[] {
    const senders = new Map<string, string>();
    for (const event of events) {
        const userId = event.getSender();
        if (!userId || senders.has(userId)) continue;
        const displayName = event.sender?.name?.trim();
        senders.set(userId, displayName || userId);
    }

    return Array.from(senders, ([userId, label]) => ({ userId, label })).sort(
        (a, b) => a.label.localeCompare(b.label) || a.userId.localeCompare(b.userId),
    );
}

/**
 * 统计已加载事件中无法按文件名匹配的项：未解密/解密失败，或已是文件但缺少可见文件名。
 * 用于向用户诚实地说明搜索覆盖范围。
 */
export function countUnsearchableFileEvents(events: MatrixEvent[]): number {
    let count = 0;
    for (const event of events) {
        const info = getFileEventInfo(event);
        if (info.availability !== "available" || (info.category !== null && info.filename === null)) {
            count++;
        }
    }
    return count;
}

/** 计算筛选栏的展示状态。 */
export function getFilePanelFilterStatus({
    filters,
    loadedCount,
    unsearchableCount,
    canBackPaginate,
    backPaginating,
    timelineLoading,
    indexIncomplete = false,
}: {
    filters: FilePanelFilterState;
    loadedCount: number;
    unsearchableCount: number;
    canBackPaginate: boolean;
    backPaginating: boolean;
    timelineLoading: boolean;
    /** 本机加密索引是否仍在处理该房间（可能缺少历史）。 */
    indexIncomplete?: boolean;
}): FilePanelFilterStatus {
    const filtered = hasActiveFileFilters(filters);
    const paginationComplete = !canBackPaginate || backPaginating || timelineLoading;
    return {
        showFilterBar: loadedCount > 0 || filtered,
        loadingState: timelineLoading ? "files" : backPaginating ? "older_files" : null,
        showResultCount: loadedCount > 0,
        resultCountFiltered: filtered,
        showMoreFilesHint: !filtered && !paginationComplete,
        showLoadedOnlyHint: filtered && !paginationComplete,
        showIndexIncompleteHint: indexIncomplete,
        showUnsearchableHint: unsearchableCount > 0,
    };
}
