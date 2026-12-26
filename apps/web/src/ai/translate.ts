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
import { logger } from "matrix-js-sdk/src/logger";

import { MatrixClientPeg } from "../MatrixClientPeg";
import { getUserLanguage } from "../i18n/settings";

/** 服务端 AI 翻译接口路径（配合 ClientPrefix.Unstable 使用）。 */
export const TRANSLATE_PATH = "/im.neboer.ai/translate";

/** 未获取到界面语言时使用的默认目标语言。 */
export const DEFAULT_TARGET_LANGUAGE = "zh-Hans";

/** 上下文中最多携带的历史消息条数。 */
export const MAX_CONTEXT_MESSAGES = 8;

/** 允许翻译的消息类型：仅纯文本类消息，排除图片、文件、音频等。 */
const TRANSLATABLE_MSGTYPES: ReadonlySet<string> = new Set<string>([MsgType.Text, MsgType.Emote, MsgType.Notice]);

export interface TranslateTargetMessage {
    event_id: string;
    sender: string;
    body: string;
}

export interface TranslateContextMessage {
    sender: string;
    body: string;
}

export interface TranslateRequestPayload {
    target_language: string;
    message: TranslateTargetMessage;
    context: TranslateContextMessage[];
}

export interface TranslateResponse {
    translation: string;
    provider?: string;
    model?: string;
}

export interface ExtractedMessage {
    eventId: string;
    sender: string;
    body: string;
}

export type AITranslateErrorKind = "not-translatable" | "disabled" | "invalid-response" | "failed";

/** AI 翻译错误，供界面映射为可读提示。 */
export class AITranslateError extends Error {
    public constructor(
        public readonly kind: AITranslateErrorKind,
        message: string,
        public readonly detail?: string,
    ) {
        super(message);
        this.name = "AITranslateError";
    }
}

/**
 * 获取可翻译的明文内容。
 * 仅接受 m.room.message 文本类消息，且必须未撤回、已成功解密（非解密失败）、明文 body 非空。
 */
export function getTranslatableContent(mxEvent: MatrixEvent): IContent | null {
    if (!mxEvent || mxEvent.isRedacted() || mxEvent.isDecryptionFailure()) {
        return null;
    }

    // 编辑事件（m.replace）不是独立消息，不参与翻译或上下文
    if (mxEvent.isRelation(RelationType.Replace)) {
        return null;
    }

    if (mxEvent.getType() !== EventType.RoomMessage) {
        return null;
    }

    let content: IContent | null;
    if (mxEvent.isEncrypted()) {
        // 加密事件必须已经解密出明文内容，未解密事件绝不参与翻译
        content = mxEvent.getClearContent();
        if (!content) {
            return null;
        }
    } else {
        content = mxEvent.getContent();
    }

    if (!content) {
        return null;
    }

    const msgtype = content.msgtype;
    if (typeof msgtype !== "string" || !TRANSLATABLE_MSGTYPES.has(msgtype)) {
        return null;
    }

    const body = content.body;
    if (typeof body !== "string" || body.trim().length === 0) {
        return null;
    }

    return content;
}

/** 判断一条事件是否允许显示「翻译」菜单项。 */
export function isTranslatableEvent(mxEvent: MatrixEvent): boolean {
    return getTranslatableContent(mxEvent) !== null;
}

/** 提取翻译接口所需的明文消息；不可翻译时返回 null。 */
export function extractTranslatableMessage(mxEvent: MatrixEvent): ExtractedMessage | null {
    const content = getTranslatableContent(mxEvent);
    if (!content) {
        return null;
    }

    return {
        eventId: mxEvent.getId() ?? "",
        sender: mxEvent.getSender() ?? "",
        body: content.body as string,
    };
}

/**
 * 将界面语言映射为服务端约定的 BCP-47 目标语言。
 * - 空值或无法解析时回退到 zh-Hans
 * - 所有中文变体（zh、zh_Hans、zh_Hant、zh_CN 等）统一为 zh-Hans
 * - en_EN -> en、pt_BR -> pt-BR、de_DE -> de-DE
 */
export function mapLanguageToTarget(language: string | null | undefined): string {
    const raw = (language ?? "").trim();
    if (raw.length === 0) {
        return DEFAULT_TARGET_LANGUAGE;
    }

    const parts = raw
        .replace(/_/g, "-")
        .split("-")
        .filter((part) => part.length > 0);
    if (parts.length === 0) {
        return DEFAULT_TARGET_LANGUAGE;
    }

    const [first, ...rest] = parts;
    const primary = first.toLowerCase();
    if (primary === "zh") {
        return "zh-Hans";
    }

    // en_EN / en-en 这类语言与地区重复的写法折叠为单一语言代码
    if (rest.length === 1 && rest[0].toLowerCase() === primary) {
        return primary;
    }

    return [primary, ...rest.map(formatSubtag)].join("-");
}

/** 将 BCP-47 子标签规范化为常见大小写形式（脚本首字母大写、地区大写）。 */
function formatSubtag(subtag: string): string {
    if (/^[a-z]{4}$/i.test(subtag)) {
        return subtag[0].toUpperCase() + subtag.slice(1).toLowerCase();
    }
    if (/^[a-z]{2}$/i.test(subtag)) {
        return subtag.toUpperCase();
    }
    return subtag.toLowerCase();
}

/** 读取当前界面语言并映射为目标翻译语言。 */
export function getTargetLanguage(): string {
    try {
        return mapLanguageToTarget(getUserLanguage());
    } catch (error) {
        logger.warn("Failed to read UI language for AI translation", error);
        return DEFAULT_TARGET_LANGUAGE;
    }
}

/**
 * 构建上下文：目标事件之前最近最多 maxContextMessages 条可翻译文本消息，
 * 保持时间顺序（由旧到新）。若时间线中找不到目标事件，则按时间戳回退。
 */
export function buildTranslationContext(
    targetEvent: MatrixEvent,
    timelineEvents: readonly MatrixEvent[],
    maxContextMessages: number = MAX_CONTEXT_MESSAGES,
): TranslateContextMessage[] {
    const limit = Math.max(0, Math.floor(maxContextMessages));
    if (limit === 0 || timelineEvents.length === 0) {
        return [];
    }

    const targetId = targetEvent.getId();
    const isTarget = (event: MatrixEvent): boolean =>
        event === targetEvent || (targetId !== undefined && event.getId() === targetId);

    // searchEndIndex 为扫描的上界（不包含），从 searchEndIndex - 1 开始向前收集
    let searchEndIndex: number;
    const targetIndex = timelineEvents.findIndex(isTarget);
    if (targetIndex >= 0) {
        searchEndIndex = targetIndex;
    } else {
        const targetTs = targetEvent.getTs();
        if (!Number.isFinite(targetTs)) {
            // 既不在时间线里也没有有效时间戳，返回空上下文
            return [];
        }
        // 时间线按时间从旧到新排列，找到第一个不早于目标事件的位置
        const firstNotBeforeIndex = timelineEvents.findIndex((event) => event.getTs() >= targetTs);
        searchEndIndex = firstNotBeforeIndex === -1 ? timelineEvents.length : firstNotBeforeIndex;
    }

    const context: TranslateContextMessage[] = [];
    for (let i = searchEndIndex - 1; i >= 0 && context.length < limit; i--) {
        const event = timelineEvents[i];
        if (isTarget(event)) {
            continue;
        }
        const extracted = extractTranslatableMessage(event);
        if (extracted) {
            context.push({ sender: extracted.sender, body: extracted.body });
        }
    }

    // 收集时是由新到旧，反转后保持由旧到新的时间顺序
    context.reverse();
    return context;
}

/** 从房间 live timeline 读取事件列表；任何异常情况下返回空数组。 */
export function getTranslationTimelineEvents(
    mxEvent: MatrixEvent,
    client: MatrixClient = MatrixClientPeg.safeGet(),
): MatrixEvent[] {
    try {
        const roomId = mxEvent.getRoomId();
        if (!roomId) {
            return [];
        }
        const room = client.getRoom(roomId);
        return room?.getLiveTimeline().getEvents() ?? [];
    } catch (error) {
        logger.warn("Failed to read room timeline for AI translation context", error);
        return [];
    }
}

/** 根据时间线事件构建完整请求体；目标事件不可翻译时返回 null。 */
export function buildTranslationPayload(
    mxEvent: MatrixEvent,
    timelineEvents: readonly MatrixEvent[],
    targetLanguage: string = getTargetLanguage(),
    maxContextMessages: number = MAX_CONTEXT_MESSAGES,
): TranslateRequestPayload | null {
    const extracted = extractTranslatableMessage(mxEvent);
    if (!extracted) {
        return null;
    }

    // 统一将界面语言/原始标签映射为服务端约定的 BCP-47；非法输入回退到 zh-Hans
    const normalizedTarget = mapLanguageToTarget(targetLanguage);
    return {
        target_language: normalizedTarget,
        message: {
            event_id: extracted.eventId,
            sender: extracted.sender,
            body: extracted.body,
        },
        context: buildTranslationContext(mxEvent, timelineEvents, maxContextMessages),
    };
}

/** 从当前客户端所在房间构建请求体。 */
export function buildTranslationPayloadForClient(
    mxEvent: MatrixEvent,
    client: MatrixClient = MatrixClientPeg.safeGet(),
    targetLanguage: string = getTargetLanguage(),
    maxContextMessages: number = MAX_CONTEXT_MESSAGES,
): TranslateRequestPayload | null {
    if (!isTranslatableEvent(mxEvent)) {
        return null;
    }
    const timelineEvents = getTranslationTimelineEvents(mxEvent, client);
    return buildTranslationPayload(mxEvent, timelineEvents, targetLanguage, maxContextMessages);
}

export interface TranslateMessageOptions {
    client?: MatrixClient;
    targetLanguage?: string;
    signal?: AbortSignal;
    maxContextMessages?: number;
}

/**
 * 通过 MatrixClient 的认证请求调用 homeserver 上的 AI 翻译端点。
 * token 只会发送给用户自己的 homeserver，不直接请求任何第三方。
 */
export async function translateMessage(
    mxEvent: MatrixEvent,
    options: TranslateMessageOptions = {},
): Promise<TranslateResponse> {
    const client = options.client ?? MatrixClientPeg.safeGet();
    const targetLanguage = options.targetLanguage ?? getTargetLanguage();
    const payload = buildTranslationPayloadForClient(
        mxEvent,
        client,
        targetLanguage,
        options.maxContextMessages ?? MAX_CONTEXT_MESSAGES,
    );
    if (!payload) {
        throw new AITranslateError("not-translatable", "Message is not eligible for AI translation");
    }

    let response: TranslateResponse;
    try {
        response = await client.http.authedRequest<TranslateResponse>(Method.Post, TRANSLATE_PATH, {}, payload, {
            prefix: ClientPrefix.Unstable,
            abortSignal: options.signal,
        });
    } catch (error) {
        if (options.signal?.aborted) {
            throw error;
        }
        throw normalizeTranslateError(error);
    }

    if (!response || typeof response.translation !== "string" || response.translation.trim().length === 0) {
        throw new AITranslateError("invalid-response", "AI translation service returned an invalid response");
    }

    return {
        translation: response.translation,
        provider: typeof response.provider === "string" && response.provider.length > 0 ? response.provider : undefined,
        model: typeof response.model === "string" && response.model.length > 0 ? response.model : undefined,
    };
}

interface TranslateErrorDetails {
    errcode?: string;
    httpStatus?: number;
    message?: string;
}

/** 从 MatrixError、普通 Error 或类 Matrix 错误对象中提取可读字段。 */
function extractErrorDetails(error: unknown): TranslateErrorDetails {
    if (error instanceof MatrixError) {
        return {
            errcode: error.errcode,
            httpStatus: error.httpStatus,
            // 优先使用服务端返回的原始 error 文案，避免带有 MatrixError 前缀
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

/** 将底层异常转换为带有分类信息的 AITranslateError。 */
function normalizeTranslateError(error: unknown): AITranslateError {
    if (error instanceof AITranslateError) {
        return error;
    }

    const details = extractErrorDetails(error);
    const detail = details.message;
    // 404 / M_NOT_FOUND 表示服务端未启用 AI 翻译
    if (details.httpStatus === 404 || details.errcode === "M_NOT_FOUND") {
        return new AITranslateError("disabled", "AI translation is not enabled on this server", detail);
    }
    if (detail) {
        return new AITranslateError("failed", detail, detail);
    }
    return new AITranslateError("failed", "AI translation failed");
}
