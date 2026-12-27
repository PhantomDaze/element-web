/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import {
    ClientPrefix,
    EventType,
    MatrixError,
    Method,
    MsgType,
    RelationType,
    type IContent,
    type MatrixClient,
    type MatrixEvent,
} from "matrix-js-sdk/src/matrix";

import { MatrixClientPeg } from "../MatrixClientPeg";

/** 待办上下文接口路径（配合 ClientPrefix.Unstable 使用）。 */
export const TODO_CONTEXT_PATH = "/im.neboer.todo/context";

/** 待办分派接口路径（配合 ClientPrefix.Unstable 使用）。 */
export const TODO_ASSIGN_PATH = "/im.neboer.todo/assign";

/** 待办标题的最大长度（按 Unicode 码点计）。 */
export const TODO_TITLE_MAX_LENGTH = 120;

/** 允许分派为待办的消息类型：仅纯文本类消息。 */
const TODO_MSGTYPES: ReadonlySet<string> = new Set<string>([MsgType.Text, MsgType.Emote, MsgType.Notice]);

/** 本地 datetime-local 输入格式：YYYY-MM-DDTHH:mm，可选 :ss 与 1-3 位毫秒。 */
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

/** RFC3339 时间格式：必须带 Z 或 ±HH:MM 时区，可选 1-9 位小数秒。 */
const RFC3339_DATETIME_RE =
    /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|([+-])(\d{2}):(\d{2}))$/;

/** 服务端未启用待办集成时固定返回的错误详情。 */
const TODO_NOT_ENABLED_DETAIL = "Todo 集成未启用";

export interface TodoGroup {
    id: string;
    name: string;
    role?: string;
}

export interface TodoTarget {
    group_id: string;
    /** 实际服务端返回 todo 数字 ID 的字符串形式；兼容契约示例中的数字并保留原值。 */
    user_id?: string | number;
    username: string;
    matrix_user_id?: string;
}

export interface TodoContext {
    linked: boolean;
    username: string | null;
    groups: TodoGroup[];
    targets: TodoTarget[];
}

export interface TodoAssignRequest {
    title: string;
    content: string;
    group_id?: string;
    assigned_to: string;
    due_at?: string;
}

export interface TodoAssignResponse {
    ok?: boolean;
    todo?: {
        id?: string;
        title?: string;
        username?: string;
        due_at?: string | null;
        completed?: boolean;
        [key: string]: unknown;
    };
}

export interface TodoSource {
    eventId: string;
    body: string;
}

export type TodoErrorKind = "not_enabled" | "unauthorized" | "invalid_response" | "invalid_input" | "failed";

/** 输入校验失败时对应的表单字段，供界面映射为具体提示。 */
export type TodoInputField = "title" | "assignee" | "due";

export interface TodoRequestOptions {
    client?: MatrixClient;
    signal?: AbortSignal;
}

/** 待办服务错误，携带分类、原始详情与 HTTP 状态码，供界面映射为可读提示。 */
export class TodoError extends Error {
    public readonly kind: TodoErrorKind;
    public readonly detail?: string;
    public readonly httpStatus?: number;
    public readonly field?: TodoInputField;

    public constructor(
        kind: TodoErrorKind,
        message?: string,
        detail?: string,
        httpStatus?: number,
        field?: TodoInputField,
    ) {
        super(message ?? kind);
        this.name = "TodoError";
        this.kind = kind;
        this.detail = detail;
        this.httpStatus = httpStatus;
        this.field = field;
    }
}

/**
 * 获取当前用户绑定的待办上下文。
 * token 只通过认证请求发送给用户自己的 homeserver。
 */
export async function fetchTodoContext(options: TodoRequestOptions = {}): Promise<TodoContext> {
    const client = options.client ?? MatrixClientPeg.get();
    if (!client) {
        throw new TodoError("failed", "Matrix client is not available");
    }

    let response: unknown;
    try {
        response = await client.http.authedRequest<unknown>(Method.Get, TODO_CONTEXT_PATH, {}, undefined, {
            prefix: ClientPrefix.Unstable,
            abortSignal: options.signal,
        });
    } catch (error) {
        // 主动取消时保留原始 AbortError，交由调用方识别
        if (options.signal?.aborted) {
            throw error;
        }
        throw normalizeTodoError(error);
    }

    return normalizeTodoContext(response);
}

/**
 * 向服务端提交一条待办分派请求。
 * 校验不通过时直接抛出 invalid_input，绝不发送空标题或空目标。
 */
export async function assignTodo(
    request: TodoAssignRequest,
    options: TodoRequestOptions = {},
): Promise<TodoAssignResponse> {
    const title = typeof request?.title === "string" ? request.title.trim() : "";
    if (title.length === 0) {
        throw new TodoError("invalid_input", "Todo title is required", undefined, undefined, "title");
    }

    const assignedTo = typeof request?.assigned_to === "string" ? request.assigned_to.trim() : "";
    if (assignedTo.length === 0) {
        throw new TodoError("invalid_input", "Todo assignee is required", undefined, undefined, "assignee");
    }

    if (typeof request?.content !== "string") {
        throw new TodoError("invalid_input", "Todo content must be a string");
    }

    const payload: TodoAssignRequest = {
        title,
        content: request.content,
        assigned_to: assignedTo,
    };

    if (typeof request.group_id === "string" && request.group_id.trim().length > 0) {
        payload.group_id = request.group_id.trim();
    }

    if (request.due_at !== undefined && request.due_at !== null) {
        if (typeof request.due_at !== "string") {
            throw new TodoError("invalid_input", "Todo due time is invalid", undefined, undefined, "due");
        }
        const due = normalizeAssignDueAt(request.due_at);
        if (!due.valid) {
            throw new TodoError("invalid_input", "Todo due time is invalid", undefined, undefined, "due");
        }
        if (due.iso) {
            payload.due_at = due.iso;
        }
    }

    const client = options.client ?? MatrixClientPeg.get();
    if (!client) {
        throw new TodoError("failed", "Matrix client is not available");
    }

    let response: unknown;
    try {
        response = await client.http.authedRequest<unknown>(Method.Post, TODO_ASSIGN_PATH, {}, payload, {
            prefix: ClientPrefix.Unstable,
            abortSignal: options.signal,
        });
    } catch (error) {
        if (options.signal?.aborted) {
            throw error;
        }
        throw normalizeTodoError(error);
    }

    // 实际服务端返回 { ok: true, todo: {...} }；同时兼容仅含 todo 字段的 200 响应
    if (typeof response !== "object" || response === null || Array.isArray(response)) {
        throw new TodoError("invalid_response", "Todo service returned an invalid response");
    }
    const record = response as { ok?: unknown; todo?: unknown };
    const hasTodoObject = typeof record.todo === "object" && record.todo !== null;
    if (record.ok !== true && !hasTodoObject) {
        throw new TodoError("invalid_response", "Todo service returned an invalid response");
    }
    return response;
}

/**
 * 校验并归一化 assign 请求中的 due_at。
 * 仅接受带时区的 RFC3339 时间（与服务端一致），空输入视为未设置，输出统一为 UTC ISO。
 */
function normalizeAssignDueAt(input: string): { valid: true; iso?: string } | { valid: false } {
    const trimmed = typeof input === "string" ? input.trim() : "";
    if (trimmed.length === 0) {
        return { valid: true };
    }

    const match = RFC3339_DATETIME_RE.exec(trimmed);
    if (!match) {
        return { valid: false };
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const millisecond = match[7] !== undefined ? Number(match[7].padEnd(3, "0").slice(0, 3)) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
        return { valid: false };
    }

    let offsetMinutes = 0;
    if (match[9] !== undefined) {
        const offsetHour = Number(match[10]);
        const offsetMinute = Number(match[11]);
        if (offsetHour > 23 || offsetMinute > 59) {
            return { valid: false };
        }
        offsetMinutes = (offsetHour * 60 + offsetMinute) * (match[9] === "+" ? 1 : -1);
    }

    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, millisecond);
    if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day ||
        date.getUTCHours() !== hour ||
        date.getUTCMinutes() !== minute ||
        date.getUTCSeconds() !== second ||
        date.getUTCMilliseconds() !== millisecond
    ) {
        return { valid: false };
    }

    const utc = new Date(date.getTime() - offsetMinutes * 60_000);
    if (Number.isNaN(utc.getTime())) {
        return { valid: false };
    }
    return { valid: true, iso: utc.toISOString() };
}

/** 归一化单个分组；字段类型不合法时返回 null，由调用方过滤。 */
function normalizeTodoGroup(raw: unknown): TodoGroup | null {
    if (typeof raw !== "object" || raw === null) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.id !== "string" || record.id.trim().length === 0) {
        return null;
    }
    if (typeof record.name !== "string") {
        return null;
    }

    const group: TodoGroup = { id: record.id, name: record.name };
    if (typeof record.role === "string") {
        group.role = record.role;
    }
    return group;
}

/** 归一化单个分派目标；字段类型不合法时返回 null，由调用方过滤。 */
function normalizeTodoTarget(raw: unknown): TodoTarget | null {
    if (typeof raw !== "object" || raw === null) {
        return null;
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.group_id !== "string" || record.group_id.trim().length === 0) {
        return null;
    }
    if (typeof record.username !== "string" || record.username.trim().length === 0) {
        return null;
    }

    const target: TodoTarget = { group_id: record.group_id, username: record.username };
    if (typeof record.user_id === "string") {
        if (record.user_id.trim().length > 0) {
            target.user_id = record.user_id;
        }
    } else if (typeof record.user_id === "number" && Number.isFinite(record.user_id)) {
        target.user_id = record.user_id;
    }
    if (typeof record.matrix_user_id === "string") {
        target.matrix_user_id = record.matrix_user_id;
    }
    return target;
}

/**
 * 将上下文接口响应归一化为 TodoContext。
 * 响应结构非法时抛出 invalid_response；分组/目标中的非法项会被过滤而非导致崩溃。
 */
export function normalizeTodoContext(raw: unknown): TodoContext {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new TodoError("invalid_response", "Todo context response is invalid");
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.linked !== "boolean") {
        throw new TodoError("invalid_response", "Todo context response is missing linked flag");
    }

    if (!record.linked) {
        return { linked: false, username: null, groups: [], targets: [] };
    }

    const username = typeof record.username === "string" ? record.username : null;
    const groups = Array.isArray(record.groups)
        ? record.groups.map(normalizeTodoGroup).filter((group): group is TodoGroup => group !== null)
        : [];
    const targets = Array.isArray(record.targets)
        ? record.targets.map(normalizeTodoTarget).filter((target): target is TodoTarget => target !== null)
        : [];

    return { linked: true, username, groups, targets };
}

interface TodoErrorDetails {
    errcode?: string;
    httpStatus?: number;
    detail?: string;
}

/** 从 MatrixError、普通 Error 或类 Matrix 错误对象中提取可读字段。 */
function extractTodoErrorDetails(error: unknown): TodoErrorDetails {
    if (error instanceof MatrixError) {
        return {
            errcode: error.errcode,
            httpStatus: error.httpStatus,
            detail: error.error || error.message,
        };
    }

    if (error instanceof Error) {
        const record = error as Error & { errcode?: unknown; httpStatus?: unknown; error?: unknown };
        return {
            errcode: typeof record.errcode === "string" ? record.errcode : undefined,
            httpStatus: typeof record.httpStatus === "number" ? record.httpStatus : undefined,
            detail: typeof record.error === "string" && record.error.length > 0 ? record.error : error.message,
        };
    }

    if (typeof error === "object" && error !== null) {
        const record = error as Record<string, unknown>;
        return {
            errcode: typeof record.errcode === "string" ? record.errcode : undefined,
            httpStatus: typeof record.httpStatus === "number" ? record.httpStatus : undefined,
            detail:
                typeof record.error === "string"
                    ? record.error
                    : typeof record.message === "string"
                      ? record.message
                      : undefined,
        };
    }

    if (typeof error === "string") {
        return { detail: error };
    }
    if (typeof error === "number" || typeof error === "boolean" || typeof error === "bigint") {
        return { detail: String(error) };
    }
    return {};
}

/** 将底层异常归一化为带分类信息的 TodoError。 */
export function normalizeTodoError(error: unknown): TodoError {
    if (error instanceof TodoError) {
        return error;
    }

    const details = extractTodoErrorDetails(error);
    const detail = details.detail && details.detail.length > 0 ? details.detail : undefined;

    // 仅路由缺失或服务端固定的未启用提示才归为 not_enabled；上游 404 保留为 failed 以展示详情
    const isNotFound = details.httpStatus === 404 || details.errcode === "M_NOT_FOUND";
    const isNotEnabled =
        details.errcode === "M_UNRECOGNIZED" ||
        (isNotFound && (detail === undefined || detail === TODO_NOT_ENABLED_DETAIL));
    if (isNotEnabled) {
        return new TodoError("not_enabled", "Todo service is not enabled on this server", detail, details.httpStatus);
    }
    if (
        details.httpStatus === 401 ||
        details.httpStatus === 403 ||
        details.errcode === "M_UNKNOWN_TOKEN" ||
        details.errcode === "M_MISSING_TOKEN" ||
        details.errcode === "M_FORBIDDEN"
    ) {
        return new TodoError("unauthorized", "Todo service request is not authorized", detail, details.httpStatus);
    }
    return new TodoError("failed", detail ?? "Todo request failed", detail, details.httpStatus);
}

/**
 * 提取可作为待办内容的明文来源。
 * 仅接受 m.room.message 文本类消息，且必须未撤回、已成功解密（非解密失败）、非编辑替换、明文 body 非空。
 */
export function extractTodoSource(mxEvent: MatrixEvent | null | undefined): TodoSource | null {
    if (!mxEvent || mxEvent.isRedacted() || mxEvent.isDecryptionFailure()) {
        return null;
    }

    // 编辑事件（m.replace）不是独立消息，不参与待办分派
    if (mxEvent.isRelation(RelationType.Replace)) {
        return null;
    }

    if (mxEvent.getType() !== EventType.RoomMessage) {
        return null;
    }

    // 加密事件必须先成功解密；随后统一用 getContent() 读取，
    // 这样既能避免使用未解密密文，也能取到编辑替换（m.replace）后的新内容。
    if (mxEvent.isEncrypted() && !mxEvent.getClearContent()) {
        return null;
    }
    const content: IContent | null = mxEvent.getContent();
    if (!content) {
        return null;
    }

    const msgtype = content.msgtype;
    if (typeof msgtype !== "string" || !TODO_MSGTYPES.has(msgtype)) {
        return null;
    }

    const body = content.body;
    if (typeof body !== "string" || body.trim().length === 0) {
        return null;
    }

    return { eventId: mxEvent.getId() ?? "", body };
}

/** 判断一条事件是否允许显示「分派为待办」菜单项。 */
export function isTodoAssignableEvent(mxEvent: MatrixEvent | null | undefined): boolean {
    return extractTodoSource(mxEvent) !== null;
}

/**
 * 从消息正文生成默认待办标题：取首个 trim 后非空的行并 trim，按 Unicode 码点截断。
 */
export function buildDefaultTodoTitle(body: string, maxLength: number = TODO_TITLE_MAX_LENGTH): string {
    if (typeof body !== "string" || body.length === 0) {
        return "";
    }

    const firstLine = body
        .split(/\r\n|\r|\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
    if (!firstLine) {
        return "";
    }

    const limit = Math.max(0, Math.floor(maxLength));
    if (limit === 0) {
        return "";
    }
    // 使用 Array.from 按码点拆分，避免截断代理对
    return Array.from(firstLine).slice(0, limit).join("");
}

/** 返回默认选中的分组 id（首个分组），没有分组时返回空字符串。 */
export function resolveDefaultGroupId(groups: readonly TodoGroup[]): string {
    return groups.length > 0 ? groups[0].id : "";
}

/** 按分组 id 严格过滤分派目标；分组 id 为空或空白时返回空数组。 */
export function filterTodoTargets(targets: readonly TodoTarget[], groupId: string): TodoTarget[] {
    if (typeof groupId !== "string" || groupId.trim().length === 0) {
        return [];
    }
    return targets.filter((target) => target.group_id === groupId);
}

/**
 * 解析 datetime-local 输入并按本地时区转换为 UTC ISO 字符串。
 * 空输入视为未设置截止时间；格式错误、字段溢出或本地 DST 跳过的时间返回 valid: false。
 */
export function parseLocalDueAt(input: string): { valid: true; iso?: string } | { valid: false } {
    const trimmed = typeof input === "string" ? input.trim() : "";
    if (trimmed.length === 0) {
        return { valid: true };
    }

    const match = LOCAL_DATETIME_RE.exec(trimmed);
    if (!match) {
        return { valid: false };
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    const millisecond = match[7] !== undefined ? Number(match[7].padEnd(3, "0")) : 0;

    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
        return { valid: false };
    }

    // new Date 会把 0-99 年映射到 1900-1999，需要再用 setFullYear 还原真实年份
    const date = new Date(year, month - 1, day, hour, minute, second, millisecond);
    if (year >= 0 && year <= 99) {
        date.setFullYear(year);
    }

    // 校验各字段未因大小月、闰年或本地 DST 跳变而溢出
    if (
        date.getFullYear() !== year ||
        date.getMonth() !== month - 1 ||
        date.getDate() !== day ||
        date.getHours() !== hour ||
        date.getMinutes() !== minute ||
        date.getSeconds() !== second ||
        date.getMilliseconds() !== millisecond
    ) {
        return { valid: false };
    }

    return { valid: true, iso: date.toISOString() };
}

/** 根据表单输入构建待办分派请求体；必填缺失或截止时间非法时抛出 invalid_input。 */
export function buildTodoAssignRequest(params: {
    title: string;
    content: string;
    groupId: string;
    assignedTo: string;
    dueAtInput: string;
}): TodoAssignRequest {
    const title = typeof params.title === "string" ? params.title.trim() : "";
    if (title.length === 0) {
        throw new TodoError("invalid_input", "Todo title is required", undefined, undefined, "title");
    }

    const assignedTo = typeof params.assignedTo === "string" ? params.assignedTo.trim() : "";
    if (assignedTo.length === 0) {
        throw new TodoError("invalid_input", "Todo assignee is required", undefined, undefined, "assignee");
    }

    const due = parseLocalDueAt(params.dueAtInput);
    if (!due.valid) {
        throw new TodoError("invalid_input", "Todo due time is invalid", undefined, undefined, "due");
    }

    const groupId = typeof params.groupId === "string" ? params.groupId.trim() : "";
    const request: TodoAssignRequest = {
        title,
        content: params.content,
        assigned_to: assignedTo,
    };
    if (groupId.length > 0) {
        request.group_id = groupId;
    }
    if (due.iso) {
        request.due_at = due.iso;
    }
    return request;
}
