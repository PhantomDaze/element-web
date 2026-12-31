/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { type IRoomEventFilter } from "matrix-js-sdk/src/matrix";

/** 搜索筛选支持的消息类型（对应 `m.room.message` 的 content.msgtype）。 */
export const SEARCH_MSGTYPES = ["m.text", "m.image", "m.file", "m.audio", "m.video"] as const;

/** 搜索筛选支持的消息类型值。 */
export type SearchMsgType = (typeof SEARCH_MSGTYPES)[number];

/**
 * 搜索筛选条件（UI 状态）。
 *
 * 日期字段使用 `<input type="date">` 的本地日期值（YYYY-MM-DD）。转换为时间戳时按
 * 浏览器本地时区解释：起始日期取当天 00:00:00.000，结束日期取当天 23:59:59.999。
 */
export interface SearchFilters {
    /** 发送者完整 Matrix 用户 ID（例如 `@alice:example.org`）；空字符串表示不筛选。 */
    sender: string;
    /** 选中的消息类型列表；空数组表示不筛选。 */
    msgtypes: SearchMsgType[];
    /** 起始本地日期（YYYY-MM-DD，包含当天）；null 表示不限。 */
    dateFrom: string | null;
    /** 结束本地日期（YYYY-MM-DD，包含当天）；null 表示不限。 */
    dateTo: string | null;
}

/** 默认（未筛选）状态。msgtypes 使用冻结数组，避免共享引用被意外修改。 */
export const DEFAULT_SEARCH_FILTERS: Readonly<SearchFilters> = Object.freeze({
    sender: "",
    msgtypes: Object.freeze([]) as unknown as SearchMsgType[],
    dateFrom: null,
    dateTo: null,
});

/** 创建一份全新的默认筛选状态（含独立的 msgtypes 数组），用于重置/关闭搜索。 */
export function createDefaultSearchFilters(): SearchFilters {
    return {
        sender: "",
        msgtypes: [],
        dateFrom: null,
        dateTo: null,
    };
}

/** Matrix 用户 ID 最大字节数（与服务端 ruma `UserId::parse` 的 255 字节限制一致）。 */
const MATRIX_USER_ID_MAX_BYTES = 255;

/** 判断 Matrix 用户 ID 本地部分是否合法（非空且不含空白、控制字符和冒号）。 */
function isValidMatrixLocalpart(localpart: string): boolean {
    if (localpart === "") return false;
    for (const char of localpart) {
        const codePoint = char.codePointAt(0)!;
        // 拒绝冒号、C0 控制字符、DEL 与所有空白字符
        if (codePoint === 0x3a || codePoint <= 0x20 || codePoint === 0x7f || /\s/u.test(char)) return false;
    }
    return true;
}

/** 普通 server name 主机部分（域名或 IPv4；与 ruma 服务端校验保持同等宽松度）。 */
const MATRIX_SERVER_NAME_HOST_PATTERN = /^[A-Za-z0-9.-]+$/;

/** IPv6 字面量 server name（带可选端口）。 */
const MATRIX_IPV6_SERVER_NAME_PATTERN = /^\[[0-9A-Fa-f:.]+\](?::(\d+))?$/;

/** 校验 Matrix server name（主机 + 可选端口），与 ruma `server_name::validate` 对齐。 */
function isValidMatrixServerName(serverName: string): boolean {
    if (serverName === "") return false;
    if (serverName.startsWith("[")) {
        const match = MATRIX_IPV6_SERVER_NAME_PATTERN.exec(serverName);
        if (!match) return false;
        if (match[1] === undefined) return true;
        return Number(match[1]) <= 65535;
    }
    const colonIndex = serverName.indexOf(":");
    const host = colonIndex === -1 ? serverName : serverName.slice(0, colonIndex);
    if (!MATRIX_SERVER_NAME_HOST_PATTERN.test(host)) return false;
    if (colonIndex === -1) return true;
    const port = serverName.slice(colonIndex + 1);
    // 端口必须是十进制数字且不超过 u16 上限
    if (!/^\d+$/.test(port)) return false;
    return Number(port) <= 65535;
}

/**
 * 判断字符串是否为合法 Matrix 用户 ID（完整 ID，例如 `@alice:example.org`）。
 *
 * 空字符串由调用方单独视为“不筛选”；调用方在传入前会 trim 首尾空白，这里不自动 trim，
 * 以便直接拒绝包含空白/控制字符或超过 255 字节的 ID。IPv6 字面量只做轻量格式校验，
 * 精确合法性仍由服务端 `UserId::parse` 兜底。
 */
export function isValidMatrixUserId(value: string): boolean {
    if (new TextEncoder().encode(value).length > MATRIX_USER_ID_MAX_BYTES) return false;
    if (!value.startsWith("@")) return false;
    const colonIndex = value.indexOf(":");
    // colonIndex === 1 表示本地部分为空
    if (colonIndex <= 1) return false;
    const localpart = value.slice(1, colonIndex);
    if (!isValidMatrixLocalpart(localpart)) return false;
    return isValidMatrixServerName(value.slice(colonIndex + 1));
}

/** 判断日期范围是否倒置（from 晚于 to）。日期值为 YYYY-MM-DD，可直接按字符串比较。 */
export function isSearchDateRangeInverted(
    filters: Pick<SearchFilters, "dateFrom" | "dateTo"> | { dateFrom: string | null; dateTo: string | null },
): boolean {
    return filters.dateFrom !== null && filters.dateTo !== null && filters.dateFrom > filters.dateTo;
}

/** 判断当前筛选条件是否允许提交搜索（发送者格式合法且日期范围不倒置）。 */
export function canSubmitSearchFilters(filters: SearchFilters): boolean {
    const sender = filters.sender.trim();
    if (sender !== "" && !isValidMatrixUserId(sender)) return false;
    return !isSearchDateRangeInverted(filters);
}

/**
 * 发送给服务端的 `search_categories.room_events.filter` 扩展结构。
 *
 * matrix-js-sdk 当前的 IRoomEventFilter 尚未包含 Conduit 新增的筛选字段，
 * 这里在其基础上扩展，仍可直接赋给 ISearchRequestBody.filter。
 */
export interface SearchRoomEventFilter extends IRoomEventFilter {
    /** 精确匹配的发送者 Matrix 用户 ID。 */
    sender?: string;
    /** 允许的事件类型列表。 */
    types?: string[];
    /** 排除的事件类型列表。 */
    not_types?: string[];
    /** 允许的 m.room.message content.msgtype 列表。 */
    msgtypes?: string[];
    /** 排除的 m.room.message content.msgtype 列表。 */
    not_msgtypes?: string[];
    /** 包含边界的 origin_server_ts 范围（epoch 毫秒）。 */
    origin_server_ts?: { from?: number; to?: number };
}

/** 构建搜索过滤条件所需的上下文。 */
export interface BuildSearchRoomEventFilterOptions {
    /** 仅搜索指定房间；undefined 表示所有房间。 */
    roomId?: string;
    /** 每页结果数量。 */
    limit: number;
}

/** 判断筛选条件中是否有任何激活项（空白发送者不算）。 */
export function hasActiveSearchFilters(filters: SearchFilters): boolean {
    return (
        filters.sender.trim() !== "" ||
        filters.msgtypes.length > 0 ||
        filters.dateFrom !== null ||
        filters.dateTo !== null
    );
}

/** 统计激活的筛选项数量，用于按钮角标（发送者 1 项、每个消息类型 1 项、每个日期 1 项）。 */
export function getActiveSearchFilterCount(filters: SearchFilters): number {
    let count = filters.sender.trim() !== "" ? 1 : 0;
    count += new Set(filters.msgtypes).size;
    if (filters.dateFrom !== null) count += 1;
    if (filters.dateTo !== null) count += 1;
    return count;
}

/** 消息类型对应的 i18n key 字面量联合，便于 `_t` 做类型检查。 */
export type SearchMsgTypeLabelKey =
    | "room|search|filter_msgtype_text"
    | "room|search|filter_msgtype_image"
    | "room|search|filter_msgtype_file"
    | "room|search|filter_msgtype_audio"
    | "room|search|filter_msgtype_video";

/** 返回消息类型对应的 i18n key（不含 `_t`，便于纯函数测试与复用）。 */
export function getSearchMsgTypeLabelKey(msgtype: SearchMsgType): SearchMsgTypeLabelKey {
    switch (msgtype) {
        case "m.text":
            return "room|search|filter_msgtype_text";
        case "m.image":
            return "room|search|filter_msgtype_image";
        case "m.file":
            return "room|search|filter_msgtype_file";
        case "m.audio":
            return "room|search|filter_msgtype_audio";
        case "m.video":
            return "room|search|filter_msgtype_video";
    }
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
    // 使用 setFullYear 而非 new Date(year, ...)，后者会把 0–99 年映射为 1900–1999 年
    const start = new Date(0);
    start.setHours(0, 0, 0, 0);
    start.setFullYear(year, month - 1, day);
    if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
        return null;
    }
    if (!endOfDay) return start.getTime();

    const nextDay = new Date(start.getTime());
    nextDay.setDate(nextDay.getDate() + 1);
    nextDay.setHours(0, 0, 0, 0);
    return nextDay.getTime() - 1;
}

/**
 * 把 UI 筛选状态序列化为 `search_categories.room_events.filter`。
 *
 * - 未启用的条件不会出现在结果中；
 * - `msgtypes` 按 UI 固定顺序去重输出，保证请求体稳定；
 * - 日期使用本地时区边界（见 {@link SearchFilters} 注释）。
 */
export function buildSearchRoomEventFilter(
    filters: SearchFilters,
    options: BuildSearchRoomEventFilterOptions,
): SearchRoomEventFilter {
    const filter: SearchRoomEventFilter = {
        limit: options.limit,
    };

    if (options.roomId !== undefined) filter.rooms = [options.roomId];

    const sender = filters.sender.trim();
    if (sender !== "") filter.sender = sender;

    if (filters.msgtypes.length > 0) {
        const selected = new Set(filters.msgtypes);
        filter.msgtypes = SEARCH_MSGTYPES.filter((msgtype) => selected.has(msgtype));
    }

    const from = parseLocalDateBoundary(filters.dateFrom, false);
    const to = parseLocalDateBoundary(filters.dateTo, true);
    // 防御性处理：倒置的日期范围不写入请求（UI 应已阻止提交）
    if (from !== null && to !== null && from > to) {
        return filter;
    }
    if (from !== null || to !== null) {
        const range: { from?: number; to?: number } = {};
        if (from !== null) range.from = from;
        if (to !== null) range.to = to;
        filter.origin_server_ts = range;
    }

    return filter;
}

/**
 * 服务端筛选校验错误的特征字段名（例如 filter/sender/msgtypes/origin_server_ts）。
 * 注意不能只凭单词 `filter` 判定：Conduit 的非筛选错误文案
 * `Search scan limit exceeded; narrow the query or room filter.` 也包含 `filter`。
 */
const FILTER_FIELD_PATTERN =
    /\b(filter|sender|senders|not_senders|types|not_types|msgtypes|not_msgtypes|origin_server_ts|rooms|not_rooms|contains_url)\b/i;

/** 字段访问形式（例如 `filter.sender is not a valid user ID`）。 */
const FILTER_FIELD_ACCESS_PATTERN = /\bfilter\.[a-z_]+\b/i;

/** 校验失败类文案通常包含 `Invalid`。 */
const INVALID_PARAMETER_TEXT_PATTERN = /\binvalid\b/i;

function getErrorErrcode(error: unknown): string | undefined {
    if (error === null || typeof error !== "object") return undefined;
    const errcode = (error as { errcode?: unknown }).errcode;
    if (typeof errcode === "string") return errcode;
    // 部分调用路径只保留响应体，额外兼容 data.errcode
    const data = (error as { data?: { errcode?: unknown } }).data;
    if (typeof data?.errcode === "string") return data.errcode;
    return undefined;
}

function collectErrorText(error: unknown): string {
    if (error === null || typeof error !== "object") return typeof error === "string" ? error : "";
    const record = error as {
        message?: unknown;
        error?: unknown;
        field?: unknown;
        data?: { error?: unknown; message?: unknown };
    };
    return [record.message, record.error, record.field, record.data?.error, record.data?.message]
        .filter((part): part is string => typeof part === "string")
        .join(" ");
}

/**
 * 判断错误是否为服务端返回的筛选参数错误（HTTP 400 `M_INVALID_PARAM` 且信息指向筛选字段）。
 *
 * `M_INVALID_PARAM` 也用于 next_batch 过期、扫描超限、搜索词过长/过多 token、
 * canonical JSON 请求体等非筛选错误，因此只有满足以下之一才视为筛选错误：
 * - 错误信息包含 `filter.<字段>`；
 * - 错误信息包含 `Invalid` 且指向 `filter` 或具体筛选字段名。
 */
export function isInvalidSearchFilterError(error: unknown): boolean {
    if (getErrorErrcode(error) !== "M_INVALID_PARAM") return false;
    const text = collectErrorText(error);
    if (FILTER_FIELD_ACCESS_PATTERN.test(text)) return true;
    return INVALID_PARAMETER_TEXT_PATTERN.test(text) && FILTER_FIELD_PATTERN.test(text);
}

function getOriginalSearchErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    if (error !== null && typeof error === "object") {
        const record = error as { message?: unknown; error?: unknown; data?: { error?: unknown; message?: unknown } };
        for (const candidate of [record.message, record.error, record.data?.error, record.data?.message]) {
            if (typeof candidate === "string" && candidate !== "") return candidate;
        }
    }
    return String(error);
}

/**
 * 把搜索错误转为用户可读文本。筛选参数错误使用本地化友好提示，其余保留原始错误信息。
 */
export function getSearchErrorMessage(error: unknown, invalidFilterMessage: string): string {
    if (isInvalidSearchFilterError(error)) return invalidFilterMessage;
    return getOriginalSearchErrorMessage(error);
}
