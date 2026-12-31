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
    THREAD_RELATION_TYPE,
    type IContent,
    type MatrixClient,
    type MatrixEvent,
    type Room,
    type Thread,
} from "matrix-js-sdk/src/matrix";
import { logger } from "matrix-js-sdk/src/logger";

import { MatrixClientPeg } from "../MatrixClientPeg";
import { _t } from "../languageHandler";
import { getTargetLanguage, mapLanguageToTarget } from "./translate";

/** 服务端 AI 摘要接口路径（配合 ClientPrefix.Unstable 使用）。 */
export const SUMMARIZE_PATH = "/im.neboer.ai/summarize";

/** 摘要模式：线程、房间与会议纪要。 */
export const SUMMARY_MODE_THREAD = "thread" as const;
export const SUMMARY_MODE_ROOM = "room" as const;
export const SUMMARY_MODE_MEETING = "meeting" as const;

export type SummarizeMode = typeof SUMMARY_MODE_THREAD | typeof SUMMARY_MODE_ROOM | typeof SUMMARY_MODE_MEETING;

/** 未读取到界面语言时使用的默认摘要语言。 */
export const DEFAULT_SUMMARY_LANGUAGE = "zh-Hans";

/** 客户端条数上限，与服务端实际裁剪预算（200 条）保持一致。 */
export const MAX_SUMMARY_SEGMENTS = 200;

/** 客户端正文字符预算，与服务端实际裁剪预算（16,000 字符）保持一致。 */
export const MAX_SUMMARY_TOTAL_CHARS = 16_000;

/** 单条消息正文的最大字符数，低于服务端 8,000 字符硬限制。 */
export const MAX_SUMMARY_SEGMENT_CHARS = 7_500;

/** 可选标题的最大字符数，低于服务端 500 字符硬限制。 */
export const MAX_SUMMARY_TITLE_CHARS = 200;

/** 发送者标识的最大字符数，低于服务端 255 字符硬限制。 */
export const MAX_SUMMARY_SENDER_CHARS = 255;

/** 语言标识的最大字符数，低于服务端 64 字符硬限制。 */
export const MAX_SUMMARY_LANGUAGE_CHARS = 64;

/** 响应字段的长度保护上限。 */
export const MAX_SUMMARY_HEADLINE_CHARS = 500;
export const MAX_SUMMARY_OVERVIEW_CHARS = 20_000;
export const MAX_SUMMARY_KEY_POINT_CHARS = 2_000;
export const MAX_SUMMARY_KEY_POINTS = 50;
export const MAX_SUMMARY_DECISION_CHARS = 2_000;
export const MAX_SUMMARY_DECISIONS = 50;
export const MAX_SUMMARY_META_CHARS = 200;

/** 允许提交的文本类消息类型，排除图片、文件、音频等非文本事件。 */
const SUMMARY_MSGTYPES: ReadonlySet<string> = new Set<string>([MsgType.Text, MsgType.Emote, MsgType.Notice]);

export interface SummarySegment {
    sender: string;
    timestamp: number;
    body: string;
}

export interface SummaryPayloadSegment {
    sender?: string;
    timestamp?: number;
    body: string;
}

export interface SummarizeRequestPayload {
    mode: SummarizeMode;
    language: string;
    title?: string;
    segments: SummaryPayloadSegment[];
}

export interface SummarizeResponse {
    headline: string;
    overview: string;
    keyPoints: string[];
    /** 会议纪要模式下服务端返回的决议列表。 */
    decisions?: string[];
    provider?: string;
    model?: string;
    truncated: boolean;
}

export interface ThreadSummaryCollection {
    segments: SummarySegment[];
    /** 是否因客户端条数、字符预算或单条长度限制而发生截断。 */
    truncated: boolean;
    /** 因客户端上限被丢弃的消息条数。 */
    droppedSegments: number;
    /** 最终提交内容的正文字符总数。 */
    totalChars: number;
}

export interface SummaryLimitOptions {
    maxSegments?: number;
    maxTotalChars?: number;
    maxSegmentChars?: number;
}

export interface SummarizePayloadOptions {
    language?: string;
    title?: string;
    mode?: SummarizeMode;
}

export interface NormalizeSummaryResponseOptions {
    mode?: SummarizeMode;
}

export interface SummarizeSegmentsOptions extends SummarizePayloadOptions, SummaryLimitOptions {
    client?: MatrixClient;
    signal?: AbortSignal;
}

export interface SummarizeThreadOptions extends SummarizeSegmentsOptions {}

export type AISummarizeErrorKind =
    | "empty"
    | "not-enabled"
    | "unauthorized"
    | "bad-request"
    | "too-large"
    | "rate-limited"
    | "upstream"
    | "invalid-response"
    | "failed";

/** AI 摘要错误，携带分类与 HTTP 状态码供界面映射为本地化提示。 */
export class AISummarizeError extends Error {
    public constructor(
        public readonly kind: AISummarizeErrorKind,
        message: string,
        public readonly detail?: string,
        public readonly httpStatus?: number,
    ) {
        super(message);
        this.name = "AISummarizeError";
    }
}

interface ReplacementRecord {
    content: IContent;
    timestamp: number;
    order: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getEventId(mxEvent: MatrixEvent): string | undefined {
    try {
        const id = mxEvent.getId();
        return typeof id === "string" && id.length > 0 ? id : undefined;
    } catch {
        return undefined;
    }
}

function normalizeTimestamp(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * 校验事件属于指定房间。缺少房间信息的合成事件保持兼容，
 * 但只要事件明确标注了其他房间就绝不纳入摘要输入。
 */
function eventBelongsToRoom(event: MatrixEvent | null | undefined, roomId: string | undefined): boolean {
    if (!event) return false;
    if (!roomId) return true;
    let eventRoomId: string | undefined;
    try {
        eventRoomId = typeof event.getRoomId === "function" ? event.getRoomId() : undefined;
    } catch {
        return false;
    }
    if (eventRoomId === undefined) return true;
    return eventRoomId === roomId;
}

function emptyThreadSummaryCollection(): ThreadSummaryCollection {
    return { segments: [], truncated: false, droppedSegments: 0, totalChars: 0 };
}

/** 截断文本并保留省略号，避免截断 UTF-16 代理对。 */
function truncateText(text: string, maxChars: number): string {
    if (maxChars <= 0) return "";
    if (text.length <= maxChars) return text;
    if (maxChars === 1) return "…";

    let end = maxChars - 1;
    const lastCodeUnit = text.charCodeAt(end - 1);
    if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
        end -= 1;
    }
    return `${text.slice(0, Math.max(0, end))}…`;
}

function isReplaceRelation(mxEvent: MatrixEvent): boolean {
    if (typeof mxEvent.isRelation === "function" && mxEvent.isRelation(RelationType.Replace)) {
        return true;
    }
    const relation = typeof mxEvent.getRelation === "function" ? mxEvent.getRelation() : null;
    return relation?.rel_type === RelationType.Replace;
}

/** 线程回复事件不属于房间主时间线摘要范围。 */
function isThreadReplyEvent(mxEvent: MatrixEvent): boolean {
    if (mxEvent.threadRootId) return true;
    if (typeof mxEvent.isRelation === "function" && mxEvent.isRelation(THREAD_RELATION_TYPE.name)) {
        return true;
    }
    const relation = typeof mxEvent.getRelation === "function" ? mxEvent.getRelation() : null;
    return relation?.rel_type === THREAD_RELATION_TYPE.name;
}

function getRelationTargetId(mxEvent: MatrixEvent): string | undefined {
    const relation = typeof mxEvent.getRelation === "function" ? mxEvent.getRelation() : null;
    if (typeof relation?.event_id === "string" && relation.event_id.length > 0) {
        return relation.event_id;
    }
    const associated = typeof mxEvent.getAssociatedId === "function" ? mxEvent.getAssociatedId() : undefined;
    return typeof associated === "string" && associated.length > 0 ? associated : undefined;
}

/** 仅接受 m.room.message、未撤回、未解密失败且已成功解密的可读事件。 */
function isReadableRoomMessage(mxEvent: MatrixEvent): boolean {
    if (!mxEvent) return false;
    if (mxEvent.isRedacted() || mxEvent.isDecryptionFailure()) return false;
    if (mxEvent.getType() !== EventType.RoomMessage) return false;
    // 加密事件必须已经解出明文内容，绝不能让密文进入摘要请求
    if (mxEvent.isEncrypted() && !mxEvent.getClearContent()) return false;
    return true;
}

function extractBody(content: IContent | null | undefined): string | null {
    if (!content) return null;
    const msgtype = content.msgtype;
    if (typeof msgtype !== "string" || !SUMMARY_MSGTYPES.has(msgtype)) {
        return null;
    }
    const body = content.body;
    if (typeof body !== "string" || body.trim().length === 0) {
        return null;
    }
    return body;
}

function extractReplacement(
    mxEvent: MatrixEvent,
    order: number,
): { targetId: string; record: ReplacementRecord } | null {
    if (!isReadableRoomMessage(mxEvent) || !isReplaceRelation(mxEvent)) {
        return null;
    }
    const targetId = getRelationTargetId(mxEvent);
    if (!targetId) return null;

    const rawContent = mxEvent.getContent();
    const newContent = (rawContent as Record<string, unknown>)["m.new_content"];
    if (!isRecord(newContent)) return null;

    const content = newContent as IContent;
    if (!extractBody(content)) return null;

    return {
        targetId,
        record: {
            content,
            timestamp: normalizeTimestamp(mxEvent.getTs()),
            order,
        },
    };
}

function collectReplacements(orderedEvents: readonly MatrixEvent[]): Map<string, ReplacementRecord> {
    const replacements = new Map<string, ReplacementRecord>();
    orderedEvents.forEach((event, order) => {
        const replacement = extractReplacement(event, order);
        if (!replacement) return;

        const existing = replacements.get(replacement.targetId);
        const isNewer =
            !existing ||
            replacement.record.timestamp > existing.timestamp ||
            (replacement.record.timestamp === existing.timestamp && replacement.record.order >= existing.order);
        if (isNewer) {
            replacements.set(replacement.targetId, replacement.record);
        }
    });
    return replacements;
}

/** 将线程根与回复事件去重并按线程顺序排列（根优先，其余保持传入顺序）。 */
function orderThreadEvents(events: readonly MatrixEvent[], rootEvent?: MatrixEvent | null): MatrixEvent[] {
    const ordered: MatrixEvent[] = [];
    const seenIds = new Set<string>();
    const seenObjects = new Set<MatrixEvent>();

    const addEvent = (event: MatrixEvent | null | undefined): void => {
        if (!event) return;
        const id = getEventId(event);
        if (id) {
            if (seenIds.has(id)) return;
            seenIds.add(id);
        } else {
            if (seenObjects.has(event)) return;
            seenObjects.add(event);
        }
        ordered.push(event);
    };

    if (rootEvent) addEvent(rootEvent);
    for (const event of events) addEvent(event);
    return ordered;
}

function extractSegmentFromEvent(
    mxEvent: MatrixEvent,
    replacementContent: IContent | undefined,
    order: number,
): { segment: SummarySegment; order: number } | null {
    if (!isReadableRoomMessage(mxEvent)) return null;

    // 已应用 m.replace 时 getContent() 返回编辑后的明文；显式编辑事件另行优先应用
    const content = replacementContent ?? mxEvent.getContent();
    const body = extractBody(content);
    if (!body) return null;

    const sender = mxEvent.getSender();
    return {
        segment: {
            sender: typeof sender === "string" ? sender : "",
            timestamp: normalizeTimestamp(mxEvent.getTs()),
            body,
        },
        order,
    };
}

function normalizeLimit(value: number | undefined, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(0, Math.floor(value));
}

/**
 * 对已收集的 segments 应用客户端上限：保留最近的消息、裁剪单条与总字符预算，并维持原顺序。
 */
export function limitSummarySegments(
    segments: readonly SummarySegment[],
    options: SummaryLimitOptions = {},
): ThreadSummaryCollection {
    const normalized = segments
        .filter((segment) => segment && typeof segment.body === "string" && segment.body.trim().length > 0)
        .map((segment) => ({
            sender: typeof segment.sender === "string" ? segment.sender : "",
            timestamp: normalizeTimestamp(segment.timestamp),
            body: segment.body,
        }));

    if (normalized.length === 0) {
        return { segments: [], truncated: false, droppedSegments: 0, totalChars: 0 };
    }

    const maxSegments = normalizeLimit(options.maxSegments, MAX_SUMMARY_SEGMENTS);
    const maxTotalChars = normalizeLimit(options.maxTotalChars, MAX_SUMMARY_TOTAL_CHARS);
    const maxSegmentChars = normalizeLimit(options.maxSegmentChars, MAX_SUMMARY_SEGMENT_CHARS);

    if (maxSegments === 0 || maxTotalChars === 0 || maxSegmentChars === 0) {
        return {
            segments: [],
            truncated: true,
            droppedSegments: normalized.length,
            totalChars: 0,
        };
    }

    let truncated = false;
    let droppedSegments = 0;
    let recent = normalized;
    if (normalized.length > maxSegments) {
        droppedSegments += normalized.length - maxSegments;
        recent = normalized.slice(-maxSegments);
        truncated = true;
    }

    const capped = recent.map((segment) => {
        const body = truncateText(segment.body, maxSegmentChars);
        if (body === segment.body) return segment;
        truncated = true;
        return { ...segment, body };
    });

    const selected: SummarySegment[] = [];
    let totalChars = 0;
    let olderDropped = 0;
    for (let i = capped.length - 1; i >= 0; i--) {
        const segment = capped[i];
        const remaining = maxTotalChars - totalChars;
        if (remaining <= 0) {
            olderDropped = i + 1;
            truncated = true;
            break;
        }
        if (segment.body.length > remaining) {
            // 已选入较新的消息时不再截断更早的消息，直接丢弃更早内容；
            // 仅当最新的单条消息本身就超出预算时才截断它。
            if (selected.length === 0) {
                const body = truncateText(segment.body, remaining);
                if (body.length > 0) {
                    selected.push({ ...segment, body });
                    totalChars += body.length;
                }
                olderDropped = i;
            } else {
                olderDropped = i + 1;
            }
            truncated = true;
            break;
        }
        selected.push(segment);
        totalChars += segment.body.length;
    }

    selected.reverse();
    droppedSegments += olderDropped;
    return { segments: selected, truncated, droppedSegments, totalChars };
}

/**
 * 从线程事件列表收集可提交的明文 segments。
 * 只接受已解密、未撤回、未解密失败的文本消息；编辑应用最新可见文本；不保留事件 ID。
 */
export function collectThreadSummarySegments(
    events: readonly MatrixEvent[],
    rootEvent?: MatrixEvent | null,
    options: SummaryLimitOptions = {},
): ThreadSummaryCollection {
    // 若根事件带有房间信息，则用它作为边界过滤跨房间事件，防止调用方混入其他房间的消息
    const rootRoomId = rootEvent && typeof rootEvent.getRoomId === "function" ? rootEvent.getRoomId() : undefined;
    const ordered = orderThreadEvents(events, rootEvent).filter((event) => eventBelongsToRoom(event, rootRoomId));
    const replacements = collectReplacements(ordered);
    const candidates: Array<{ segment: SummarySegment; order: number }> = [];

    ordered.forEach((event, order) => {
        if (isReplaceRelation(event)) return;
        const id = getEventId(event);
        const replacement = id ? replacements.get(id) : undefined;
        const extracted = extractSegmentFromEvent(event, replacement?.content, order);
        if (extracted) candidates.push(extracted);
    });

    candidates.sort((a, b) => a.segment.timestamp - b.segment.timestamp || a.order - b.order);
    return limitSummarySegments(
        candidates.map((candidate) => candidate.segment),
        options,
    );
}

function resolveSummaryThread(room: Room, mxEvent: MatrixEvent): Thread | null {
    if (typeof mxEvent.getThread === "function") {
        const attached = mxEvent.getThread();
        if (attached) return attached;
    }
    const rootId = mxEvent.threadRootId;
    if (rootId) {
        const thread = room.getThread(rootId);
        if (thread) return thread;
    }
    const eventId = getEventId(mxEvent);
    return eventId ? room.getThread(eventId) : null;
}

/**
 * 从当前房间的线程对象收集摘要输入；线程对象不可用时仅回退扫描当前房间已加载的 live timeline。
 * 不会访问其他房间，也不会向服务端请求缺失的历史消息。
 */
export function collectThreadSummaryInput(
    room: Room,
    mxEvent: MatrixEvent,
    options: SummaryLimitOptions = {},
): ThreadSummaryCollection {
    // 传入的触发事件必须属于当前房间，避免把其他房间的消息提交出去
    if (!eventBelongsToRoom(mxEvent, room.roomId)) {
        return emptyThreadSummaryCollection();
    }

    const thread = resolveSummaryThread(room, mxEvent);
    if (thread) {
        let events: MatrixEvent[] = [];
        try {
            events = thread.events;
        } catch (error) {
            logger.warn("Failed to read thread events for AI summary", error);
        }
        const threadEvents = events.filter((event) => eventBelongsToRoom(event, room.roomId));
        const threadRoot = thread.rootEvent;
        const rootEvent = eventBelongsToRoom(threadRoot, room.roomId) ? threadRoot : mxEvent;
        return collectThreadSummarySegments(threadEvents, rootEvent, options);
    }

    const rootId = mxEvent.threadRootId ?? getEventId(mxEvent);
    let roomEvents: MatrixEvent[] = [];
    try {
        roomEvents = room.getLiveTimeline()?.getEvents() ?? [];
    } catch (error) {
        logger.warn("Failed to read room timeline for AI summary fallback", error);
    }

    const relevant = roomEvents.filter((event) => {
        if (!event || !rootId || !eventBelongsToRoom(event, room.roomId)) return false;
        if (typeof event.getThread === "function" && event.getThread()?.id === rootId) return true;
        if (event.threadRootId === rootId) return true;
        if (typeof event.isRelation === "function" && event.isRelation(THREAD_RELATION_TYPE.name)) {
            return event.getRelation()?.event_id === rootId;
        }
        return false;
    });
    const rootEvent =
        roomEvents.find((event) => getEventId(event) === rootId && eventBelongsToRoom(event, room.roomId)) ?? mxEvent;
    return collectThreadSummarySegments([mxEvent, ...relevant], rootEvent, options);
}

/**
 * 从房间事件列表中收集可提交的房间摘要 segments。
 * 仅包含主时间线中已解密、未撤回、未解密失败的文本消息；排除线程回复与编辑事件本身，
 * 编辑内容按最新可见文本应用到原消息，并按时间顺序排列。
 */
export function collectRoomSummarySegments(
    events: readonly MatrixEvent[],
    roomId?: string,
    options: SummaryLimitOptions = {},
): ThreadSummaryCollection {
    const filtered = events
        .filter((event) => Boolean(event) && eventBelongsToRoom(event, roomId))
        .filter((event) => !isThreadReplyEvent(event));
    const replacements = collectReplacements(filtered);
    const candidates: Array<{ segment: SummarySegment; order: number }> = [];

    filtered.forEach((event, order) => {
        if (isReplaceRelation(event)) return;
        const id = getEventId(event);
        const replacement = id ? replacements.get(id) : undefined;
        const extracted = extractSegmentFromEvent(event, replacement?.content, order);
        if (extracted) candidates.push(extracted);
    });

    candidates.sort((a, b) => a.segment.timestamp - b.segment.timestamp || a.order - b.order);
    return limitSummarySegments(
        candidates.map((candidate) => candidate.segment),
        options,
    );
}

/**
 * 从当前房间已加载的 live timeline 收集房间摘要输入。
 * 不访问服务端历史分页，不读取其他房间，也不包含独立线程中的回复。
 */
export function collectRoomSummaryInput(room: Room, options: SummaryLimitOptions = {}): ThreadSummaryCollection {
    let events: MatrixEvent[] = [];
    try {
        events = room.getLiveTimeline()?.getEvents() ?? [];
    } catch (error) {
        logger.warn("Failed to read room timeline for AI summary", error);
    }
    return collectRoomSummarySegments(events, room.roomId, options);
}

function chunkText(text: string, maxChars: number): string[] {
    if (maxChars <= 0) return [];
    const chunks: string[] = [];
    let remaining = text;
    while (remaining.length > maxChars) {
        let cut = maxChars;
        // 尽量在空白处切分，避免把单词/句子从中间截断
        const windowStart = Math.max(0, maxChars - 200);
        for (let i = maxChars; i > windowStart; i--) {
            if (/\s/.test(remaining[i - 1])) {
                cut = i;
                break;
            }
        }
        const piece = remaining.slice(0, cut).trimEnd();
        if (piece.length > 0) chunks.push(piece);
        remaining = remaining.slice(cut).trimStart();
    }
    const tail = remaining.trim();
    if (tail.length > 0) chunks.push(tail);
    return chunks;
}

/**
 * 将粘贴的会议转写文本按段落/行拆分为多个 segments，并从开头保留不超过客户端预算的内容。
 * 单条正文不超过 7,500 字符，总量不超过 16,000 字符 / 200 段；超出时置 truncated 并报告丢弃段数。
 */
export function splitMeetingTranscript(text: string, options: SummaryLimitOptions = {}): ThreadSummaryCollection {
    const raw = typeof text === "string" ? text.replace(/\r\n?/g, "\n") : "";
    if (raw.trim().length === 0) return emptyThreadSummaryCollection();

    const maxSegments = normalizeLimit(options.maxSegments, MAX_SUMMARY_SEGMENTS);
    const maxTotalChars = normalizeLimit(options.maxTotalChars, MAX_SUMMARY_TOTAL_CHARS);
    const maxSegmentChars = normalizeLimit(options.maxSegmentChars, MAX_SUMMARY_SEGMENT_CHARS);
    if (maxSegments === 0 || maxTotalChars === 0 || maxSegmentChars === 0) {
        return { segments: [], truncated: true, droppedSegments: 0, totalChars: 0 };
    }

    const pieces: string[] = [];
    for (const paragraph of raw.split(/\n\s*\n/)) {
        for (const line of paragraph.split("\n")) {
            const trimmedLine = line.trim();
            if (trimmedLine.length === 0) continue;
            for (const chunk of chunkText(trimmedLine, maxSegmentChars)) {
                if (chunk.length > 0) pieces.push(chunk);
            }
        }
    }
    if (pieces.length === 0) return emptyThreadSummaryCollection();

    const segments: SummarySegment[] = [];
    let totalChars = 0;
    let truncated = false;
    let droppedSegments = 0;
    for (let i = 0; i < pieces.length; i++) {
        if (segments.length >= maxSegments) {
            truncated = true;
            droppedSegments = pieces.length - i;
            break;
        }
        const piece = pieces[i];
        const remaining = maxTotalChars - totalChars;
        if (remaining <= 0) {
            truncated = true;
            droppedSegments = pieces.length - i;
            break;
        }
        if (piece.length > remaining) {
            const body = truncateText(piece, remaining);
            if (body.length > 0) {
                segments.push({ sender: "", timestamp: 0, body });
                totalChars += body.length;
            }
            truncated = true;
            droppedSegments = pieces.length - i - 1;
            break;
        }
        segments.push({ sender: "", timestamp: 0, body: piece });
        totalChars += piece.length;
    }

    return { segments, truncated, droppedSegments, totalChars };
}

/** 对会议 segments 应用从开头保留的客户端上限，与房间/线程的“保留最近”策略不同。 */
function limitMeetingSegments(
    segments: readonly SummarySegment[],
    options: SummaryLimitOptions = {},
): ThreadSummaryCollection {
    const normalized = segments
        .filter((segment) => segment && typeof segment.body === "string" && segment.body.trim().length > 0)
        .map((segment) => ({
            sender: typeof segment.sender === "string" ? segment.sender : "",
            timestamp: normalizeTimestamp(segment.timestamp),
            body: segment.body,
        }));
    if (normalized.length === 0) return emptyThreadSummaryCollection();

    const maxSegments = normalizeLimit(options.maxSegments, MAX_SUMMARY_SEGMENTS);
    const maxTotalChars = normalizeLimit(options.maxTotalChars, MAX_SUMMARY_TOTAL_CHARS);
    const maxSegmentChars = normalizeLimit(options.maxSegmentChars, MAX_SUMMARY_SEGMENT_CHARS);
    if (maxSegments === 0 || maxTotalChars === 0 || maxSegmentChars === 0) {
        return { segments: [], truncated: true, droppedSegments: normalized.length, totalChars: 0 };
    }

    const selected: SummarySegment[] = [];
    let totalChars = 0;
    let truncated = false;
    let droppedSegments = 0;
    for (let i = 0; i < normalized.length; i++) {
        if (selected.length >= maxSegments) {
            truncated = true;
            droppedSegments = normalized.length - i;
            break;
        }
        const segment = normalized[i];
        let body = truncateText(segment.body, maxSegmentChars);
        if (body !== segment.body) truncated = true;
        const remaining = maxTotalChars - totalChars;
        if (remaining <= 0) {
            truncated = true;
            droppedSegments = normalized.length - i;
            break;
        }
        if (body.length > remaining) {
            body = truncateText(body, remaining);
            truncated = true;
            if (body.length > 0) {
                selected.push({ ...segment, body });
                totalChars += body.length;
            }
            droppedSegments = normalized.length - i - 1;
            break;
        }
        selected.push({ ...segment, body });
        totalChars += body.length;
    }
    return { segments: selected, truncated, droppedSegments, totalChars };
}

/** 读取当前界面语言并映射为服务端约定的 BCP-47 语言代码。 */
export function getSummaryLanguage(): string {
    try {
        return mapLanguageToTarget(getTargetLanguage());
    } catch (error) {
        logger.warn("Failed to read UI language for AI summary", error);
        return DEFAULT_SUMMARY_LANGUAGE;
    }
}

/** 构建 /summarize 请求体；语言来自现有 AI 翻译语言设置，标题可选，模式默认为线程。 */
export function buildSummarizePayload(
    segments: readonly SummarySegment[],
    options: SummarizePayloadOptions = {},
): SummarizeRequestPayload {
    const mode = options.mode ?? SUMMARY_MODE_THREAD;
    const requestedLanguage = typeof options.language === "string" ? options.language.trim() : "";
    const language = requestedLanguage.length > 0 ? mapLanguageToTarget(requestedLanguage) : getSummaryLanguage();

    // 即使绕开 collect 直接构造 payload，也始终按客户端预算裁剪文本与总量
    const limited = mode === SUMMARY_MODE_MEETING ? limitMeetingSegments(segments) : limitSummarySegments(segments);
    const payload: SummarizeRequestPayload = {
        mode,
        language: truncateText(language, MAX_SUMMARY_LANGUAGE_CHARS),
        segments:
            mode === SUMMARY_MODE_MEETING
                ? limited.segments.map((segment) => ({ body: segment.body }))
                : limited.segments.map((segment) => ({
                      sender: truncateText(segment.sender, MAX_SUMMARY_SENDER_CHARS),
                      timestamp: normalizeTimestamp(segment.timestamp),
                      body: segment.body,
                  })),
    };

    const title = typeof options.title === "string" ? truncateText(options.title.trim(), MAX_SUMMARY_TITLE_CHARS) : "";
    if (title.length > 0) {
        payload.title = title;
    }
    return payload;
}

function invalidSummaryResponse(): AISummarizeError {
    return new AISummarizeError("invalid-response", "AI summary service returned an invalid response");
}

function normalizeMeta(value: unknown, maxChars: number): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    return truncateText(trimmed, maxChars);
}

/** 严格校验并归一化摘要响应，限制字段长度，避免过大的模型输出进入界面。 */
export function normalizeSummarizeResponse(
    raw: unknown,
    options: NormalizeSummaryResponseOptions = {},
): SummarizeResponse {
    const mode = options.mode ?? SUMMARY_MODE_THREAD;
    if (!isRecord(raw)) throw invalidSummaryResponse();
    if (typeof raw.headline !== "string" || typeof raw.overview !== "string") {
        throw invalidSummaryResponse();
    }
    if (
        !Array.isArray(raw.key_points) ||
        !raw.key_points.every((point): point is string => typeof point === "string")
    ) {
        throw invalidSummaryResponse();
    }
    if (raw.truncated !== undefined && raw.truncated !== null && typeof raw.truncated !== "boolean") {
        throw invalidSummaryResponse();
    }

    const headline = truncateText(raw.headline.trim(), MAX_SUMMARY_HEADLINE_CHARS);
    const overview = truncateText(raw.overview.trim(), MAX_SUMMARY_OVERVIEW_CHARS);
    const rawPoints = raw.key_points.map((point) => point.trim()).filter((point) => point.length > 0);
    const keyPointsTruncated = rawPoints.length > MAX_SUMMARY_KEY_POINTS;
    const limitedPoints = rawPoints.slice(0, MAX_SUMMARY_KEY_POINTS);
    const keyPoints = limitedPoints.map((point) => truncateText(point, MAX_SUMMARY_KEY_POINT_CHARS));
    const pointCharsTruncated = limitedPoints.some(
        (point) => truncateText(point, MAX_SUMMARY_KEY_POINT_CHARS) !== point,
    );

    let decisions: string[] | undefined;
    let decisionsTruncated = false;
    if (mode === SUMMARY_MODE_MEETING) {
        // 会议纪要必须返回字符串数组形式的 decisions；缺失或类型错误均视为无效响应
        if (!Array.isArray(raw.decisions) || !raw.decisions.every((item): item is string => typeof item === "string")) {
            throw invalidSummaryResponse();
        }
        const rawDecisions = raw.decisions.map((item) => item.trim()).filter((item) => item.length > 0);
        decisionsTruncated = rawDecisions.length > MAX_SUMMARY_DECISIONS;
        const limitedDecisions = rawDecisions.slice(0, MAX_SUMMARY_DECISIONS);
        decisions = limitedDecisions.map((item) => truncateText(item, MAX_SUMMARY_DECISION_CHARS));
        if (limitedDecisions.some((item) => truncateText(item, MAX_SUMMARY_DECISION_CHARS) !== item)) {
            decisionsTruncated = true;
        }
    }

    if (
        headline.length === 0 &&
        overview.length === 0 &&
        keyPoints.length === 0 &&
        (!decisions || decisions.length === 0)
    ) {
        throw invalidSummaryResponse();
    }

    const result: SummarizeResponse = {
        headline,
        overview,
        keyPoints,
        provider: normalizeMeta(raw.provider, MAX_SUMMARY_META_CHARS),
        model: normalizeMeta(raw.model, MAX_SUMMARY_META_CHARS),
        truncated: raw.truncated === true || keyPointsTruncated || pointCharsTruncated || decisionsTruncated,
    };
    if (decisions !== undefined) {
        result.decisions = decisions;
    }
    return result;
}

/** 将摘要格式化为纯文本，用于复制全文。 */
export function formatSummaryAsText(summary: SummarizeResponse): string {
    const sections: string[] = [];
    if (summary.headline.length > 0) sections.push(summary.headline);
    if (summary.overview.length > 0) sections.push(summary.overview);
    if (summary.keyPoints.length > 0) {
        sections.push(summary.keyPoints.map((point) => `- ${point}`).join("\n"));
    }
    if (summary.decisions && summary.decisions.length > 0) {
        const label = _t("neboer|summarize|decisions_label");
        sections.push(`${label}\n${summary.decisions.map((decision) => `- ${decision}`).join("\n")}`);
    }
    return sections.join("\n\n");
}

interface SummarizeErrorDetails {
    errcode?: string;
    httpStatus?: number;
    message?: string;
}

function extractErrorDetails(error: unknown): SummarizeErrorDetails {
    if (error instanceof MatrixError) {
        return {
            errcode: error.errcode,
            httpStatus: error.httpStatus,
            message: error.error || error.message,
        };
    }

    if (error instanceof Error) {
        const record = error as Error & { errcode?: unknown; httpStatus?: unknown };
        return {
            errcode: typeof record.errcode === "string" ? record.errcode : undefined,
            httpStatus: typeof record.httpStatus === "number" ? record.httpStatus : undefined,
            message: error.message,
        };
    }

    if (typeof error === "object" && error !== null) {
        const record = error as Record<string, unknown>;
        return {
            errcode: typeof record.errcode === "string" ? record.errcode : undefined,
            httpStatus: typeof record.httpStatus === "number" ? record.httpStatus : undefined,
            message:
                typeof record.error === "string"
                    ? record.error
                    : typeof record.message === "string"
                      ? record.message
                      : undefined,
        };
    }

    return { message: String(error) };
}

function normalizeSummarizeError(error: unknown): AISummarizeError {
    if (error instanceof AISummarizeError) {
        return error;
    }

    const details = extractErrorDetails(error);
    const detail = details.message;

    if (details.httpStatus === 404 || details.errcode === "M_NOT_FOUND") {
        return new AISummarizeError(
            "not-enabled",
            "AI summary is not enabled on this server",
            detail,
            details.httpStatus,
        );
    }
    if (details.httpStatus === 413 || details.errcode === "M_TOO_LARGE") {
        return new AISummarizeError(
            "too-large",
            "Thread content is too large to summarize",
            detail,
            details.httpStatus,
        );
    }
    if (
        details.httpStatus === 401 ||
        details.httpStatus === 403 ||
        details.errcode === "M_UNKNOWN_TOKEN" ||
        details.errcode === "M_FORBIDDEN"
    ) {
        return new AISummarizeError("unauthorized", "Not authorized to use AI summary", detail, details.httpStatus);
    }
    if (
        details.httpStatus === 400 ||
        details.errcode === "M_BAD_JSON" ||
        details.errcode === "M_NOT_JSON" ||
        details.errcode === "M_INVALID_PARAM" ||
        details.errcode === "M_MISSING_PARAM"
    ) {
        return new AISummarizeError("bad-request", "Invalid AI summary request", detail, details.httpStatus);
    }
    if (details.httpStatus === 429 || details.errcode === "M_LIMIT_EXCEEDED") {
        return new AISummarizeError("rate-limited", "Too many AI summary requests", detail, details.httpStatus);
    }
    if (details.httpStatus !== undefined && details.httpStatus >= 500) {
        return new AISummarizeError("upstream", "AI summary service is unavailable", detail, details.httpStatus);
    }
    return new AISummarizeError("failed", detail || "AI summary failed", detail, details.httpStatus);
}

function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    if (signal.reason instanceof Error) throw signal.reason;
    throw new DOMException("Operation aborted", "AbortError");
}

/**
 * 调用 homeserver 上的 AI 线程摘要接口。
 * token 由 MatrixClient 的认证请求携带，仅请求用户自己的 homeserver；结果仅返回给调用方，不写回房间。
 */
export async function summarizeSegments(
    segments: readonly SummarySegment[],
    options: SummarizeSegmentsOptions = {},
): Promise<SummarizeResponse> {
    throwIfAborted(options.signal);
    if (!segments || segments.length === 0) {
        throw new AISummarizeError("empty", "There are no messages to summarize");
    }

    // 直接调用 summarizeSegments 时同样执行单条长度、总量与条数限制，避免绕过 collect 发送超限明文
    const mode = options.mode ?? SUMMARY_MODE_THREAD;
    const limited =
        mode === SUMMARY_MODE_MEETING
            ? limitMeetingSegments(segments, options)
            : limitSummarySegments(segments, options);
    if (limited.segments.length === 0) {
        throw new AISummarizeError("empty", "There are no messages to summarize");
    }

    const payload = buildSummarizePayload(limited.segments, {
        language: options.language,
        title: options.title,
        mode,
    });
    const client = options.client ?? MatrixClientPeg.get();
    if (!client) {
        throw new AISummarizeError("failed", "Matrix client is not available");
    }

    let raw: unknown;
    try {
        raw = await client.http.authedRequest<unknown>(Method.Post, SUMMARIZE_PATH, {}, payload, {
            prefix: ClientPrefix.Unstable,
            abortSignal: options.signal,
        });
    } catch (error) {
        if (options.signal?.aborted) throw error;
        throw normalizeSummarizeError(error);
    }

    throwIfAborted(options.signal);
    return normalizeSummarizeResponse(raw, { mode: payload.mode });
}

/** 从房间线程收集 segments 并请求摘要；线程无可总结文本时抛出 empty，不发送空请求。 */
export async function summarizeThread(
    room: Room,
    mxEvent: MatrixEvent,
    options: SummarizeThreadOptions = {},
): Promise<SummarizeResponse> {
    const collection = collectThreadSummaryInput(room, mxEvent, options);
    if (collection.segments.length === 0) {
        throw new AISummarizeError("empty", "There are no messages to summarize");
    }
    return summarizeSegments(collection.segments, options);
}

export interface SummarizeRoomOptions extends SummarizeSegmentsOptions {}

/** 从当前房间已加载的主时间线收集 segments 并请求房间摘要；无可用文本时抛出 empty。 */
export async function summarizeRoom(room: Room, options: SummarizeRoomOptions = {}): Promise<SummarizeResponse> {
    const collection = collectRoomSummaryInput(room, options);
    if (collection.segments.length === 0) {
        throw new AISummarizeError("empty", "There are no messages to summarize");
    }
    return summarizeSegments(collection.segments, { ...options, mode: SUMMARY_MODE_ROOM });
}

export interface SummarizeMeetingOptions extends SummarizeSegmentsOptions {}

/** 将粘贴的会议转写文本拆分后请求会议纪要；无可用文本时抛出 empty。 */
export async function summarizeMeetingTranscript(
    text: string,
    options: SummarizeMeetingOptions = {},
): Promise<SummarizeResponse> {
    const collection = splitMeetingTranscript(text, options);
    if (collection.segments.length === 0) {
        throw new AISummarizeError("empty", "There are no messages to summarize");
    }
    return summarizeSegments(collection.segments, { ...options, mode: SUMMARY_MODE_MEETING });
}

/** 将摘要错误映射为本地化提示；绝不拼接模型原始响应或服务端详情。 */
export function getSummaryUserMessage(error: unknown, mode: SummarizeMode = SUMMARY_MODE_THREAD): string {
    const normalized = error instanceof AISummarizeError ? error : normalizeSummarizeError(error);
    switch (normalized.kind) {
        case "empty":
            if (mode === SUMMARY_MODE_ROOM) return _t("neboer|summarize|empty_room");
            if (mode === SUMMARY_MODE_MEETING) return _t("neboer|summarize|empty_meeting");
            return _t("neboer|summarize|empty_thread");
        case "not-enabled":
            return _t("neboer|summarize|error_not_enabled");
        case "unauthorized":
            return _t("neboer|summarize|error_unauthorized");
        case "bad-request":
            return _t("neboer|summarize|error_bad_request");
        case "too-large":
            if (mode === SUMMARY_MODE_ROOM) return _t("neboer|summarize|error_too_large_room");
            if (mode === SUMMARY_MODE_MEETING) return _t("neboer|summarize|error_too_large_meeting");
            return _t("neboer|summarize|error_too_large");
        case "rate-limited":
            return _t("neboer|summarize|error_rate_limited");
        case "upstream":
            return _t("neboer|summarize|error_service_unavailable");
        case "invalid-response":
            return _t("neboer|summarize|error_invalid_response");
        case "failed":
        default:
            return _t("neboer|summarize|error_unknown");
    }
}
