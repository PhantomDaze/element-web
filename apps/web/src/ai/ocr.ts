/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { ClientPrefix, MatrixError, Method, type MatrixEvent } from "matrix-js-sdk/src/matrix";
import { type MediaEventContent } from "matrix-js-sdk/src/types";

import { MatrixClientPeg } from "../MatrixClientPeg";
import { _t } from "../languageHandler";
import { MediaEventHelper } from "../utils/MediaEventHelper";

/** OCR 原图大小上限（8 MB），与服务端默认限制保持一致 */
export const OCR_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** 提交给服务端的识别语言列表 */
export const OCR_LANGUAGES = ["zh-Hans", "en"] as const;

export interface OCRResponse {
    text: string;
    provider?: string;
    model?: string;
}

export type OCRErrorKind =
    | "not_enabled"
    | "too_large"
    | "invalid_image"
    | "unauthorized"
    | "rate_limited"
    | "server"
    | "unknown";

export class OCRError extends Error {
    public readonly kind: OCRErrorKind;
    public readonly httpStatus?: number;

    public constructor(kind: OCRErrorKind, message?: string, httpStatus?: number) {
        super(message ?? kind);
        this.name = "OCRError";
        this.kind = kind;
        this.httpStatus = httpStatus;
    }
}

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
};

/**
 * 将 mime 类型规范化为图片类型；不是 image/* 时返回 null。
 * @param mimetype 原始 mime 类型
 */
export function normalizeOCRImageMimeType(mimetype?: string | null): string | null {
    if (!mimetype) return null;
    const normalized = mimetype.split(";")[0].trim().toLowerCase();
    if (!normalized.startsWith("image/")) return null;
    if (normalized === "image/jpg") return "image/jpeg";
    return normalized;
}

/**
 * 根据文件名、事件 body 或 URL 的扩展名推断图片 mime 类型。
 */
function inferOCRImageMimeType(candidates: Array<string | null | undefined>): string | null {
    for (const candidate of candidates) {
        if (!candidate) continue;

        let name = candidate;
        try {
            name = decodeURIComponent(candidate);
        } catch {
            // 非法 URL 编码时直接使用原始字符串
        }

        // 去掉查询参数与锚点后再取扩展名
        const cleaned = name.split(/[?#]/)[0];
        const match = /\.([a-zA-Z0-9]+)$/.exec(cleaned);
        if (!match) continue;

        const mime = IMAGE_MIME_BY_EXTENSION[match[1].toLowerCase()];
        if (mime) return mime;
    }
    return null;
}

/**
 * 决定提交给 OCR 服务端的 mime_type。
 * 优先级：事件 info.mimetype（image/*）> blob.type（image/*）> 文件名/扩展名推断 > image/jpeg。
 */
export function resolveOCRImageMimeType(blob: Blob, mxEvent?: MatrixEvent, src?: string | null, name?: string): string {
    const content = mxEvent?.getContent<MediaEventContent>();
    const fromEvent = normalizeOCRImageMimeType(content?.info?.mimetype);
    if (fromEvent) return fromEvent;

    const fromBlob = normalizeOCRImageMimeType(blob.type);
    if (fromBlob) return fromBlob;

    const inferred = inferOCRImageMimeType([content?.filename, content?.body, name, src]);
    return inferred ?? "image/jpeg";
}

/**
 * 取得图片的明文 Blob。
 * 存在 mxEvent 时始终通过 MediaEventHelper 获取：加密图片会先解密、未加密图片会自动下载并修正 mime，
 * 本地刚上传的图片会命中内存缓存。绝不能在加密图片时提交密文字节，因此有事件时不再回退到 fetch(src)。
 */
export async function getOCRSourceBlob(src: string | null, mxEvent?: MatrixEvent): Promise<Blob> {
    if (mxEvent) {
        const helper = new MediaEventHelper(mxEvent);
        try {
            return await helper.sourceBlob.value;
        } catch (e) {
            throw new OCRError("invalid_image", e instanceof Error ? e.message : undefined);
        }
    }

    if (!src) {
        throw new OCRError("invalid_image");
    }

    let response: Response;
    try {
        response = await fetch(src);
    } catch (e) {
        throw new OCRError("invalid_image", e instanceof Error ? e.message : undefined);
    }
    if (!response.ok) {
        throw new OCRError("invalid_image", `HTTP ${response.status}`);
    }
    try {
        return await response.blob();
    } catch (e) {
        throw new OCRError("invalid_image", e instanceof Error ? e.message : undefined);
    }
}

/**
 * 将字节数组转换为标准 base64（分块处理，避免大数组展开导致栈溢出）。
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
    const chunkSize = 0x8000;
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const chunk = bytes.subarray(offset, offset + chunkSize);
        chunks.push(String.fromCharCode(...chunk));
    }
    return btoa(chunks.join(""));
}

/**
 * 将请求错误归类为友好的 OCR 错误。
 */
function classifyOCRError(error: unknown): OCRError {
    if (error instanceof OCRError) return error;

    let httpStatus: number | undefined;
    let errcode: string | undefined;
    if (error instanceof MatrixError) {
        httpStatus = error.httpStatus;
        errcode = error.errcode;
    } else if (typeof error === "object" && error !== null) {
        const maybeError = error as { httpStatus?: unknown; errcode?: unknown };
        if (typeof maybeError.httpStatus === "number") httpStatus = maybeError.httpStatus;
        if (typeof maybeError.errcode === "string") errcode = maybeError.errcode;
    }
    const message = error instanceof Error ? error.message : undefined;

    if (httpStatus === 404 || errcode === "M_NOT_FOUND") {
        return new OCRError("not_enabled", message, httpStatus);
    }
    if (httpStatus === 413 || errcode === "M_TOO_LARGE") {
        return new OCRError("too_large", message, httpStatus);
    }
    if (httpStatus === 401 || httpStatus === 403 || errcode === "M_UNKNOWN_TOKEN" || errcode === "M_FORBIDDEN") {
        return new OCRError("unauthorized", message, httpStatus);
    }
    if (httpStatus === 429 || errcode === "M_LIMIT_EXCEEDED") {
        return new OCRError("rate_limited", message, httpStatus);
    }
    if (httpStatus !== undefined && httpStatus >= 500) {
        return new OCRError("server", message, httpStatus);
    }
    return new OCRError("unknown", message, httpStatus);
}

/**
 * 调用服务端 AI OCR 接口识别图片文字。
 * 识别结果只返回给调用方，不会写回任何房间。
 *
 * @param src 图片地址（mxEvent 不存在时使用，可为 blob: 或 http(s) URL）
 * @param mxEvent 图片对应的 Matrix 事件（存在时通过 MediaEventHelper 获取明文）
 * @param name 图片文件名，用于在事件缺少 mimetype 时推断类型
 * @param signal 可选的取消信号，弹窗关闭时中止请求
 */
export async function performOCR(
    src: string | null,
    mxEvent?: MatrixEvent,
    name?: string,
    signal?: AbortSignal,
): Promise<OCRResponse> {
    throwIfAborted(signal);
    const blob = await getOCRSourceBlob(src, mxEvent);
    throwIfAborted(signal);

    if (blob.size > OCR_MAX_IMAGE_BYTES) {
        throw new OCRError("too_large");
    }
    if (blob.size === 0) {
        throw new OCRError("invalid_image");
    }

    const mime_type = resolveOCRImageMimeType(blob, mxEvent, src, name);
    let bytes: Uint8Array;
    try {
        bytes = new Uint8Array(await blob.arrayBuffer());
    } catch (e) {
        throw new OCRError("invalid_image", e instanceof Error ? e.message : undefined);
    }
    throwIfAborted(signal);
    const image = uint8ArrayToBase64(bytes);

    const client = MatrixClientPeg.get();
    if (!client) {
        throw new OCRError("unknown");
    }

    let response: OCRResponse;
    try {
        response = await client.http.authedRequest<OCRResponse>(
            Method.Post,
            "/im.neboer.ai/ocr",
            {},
            {
                image,
                mime_type,
                languages: [...OCR_LANGUAGES],
            },
            { prefix: ClientPrefix.Unstable, abortSignal: signal },
        );
    } catch (e) {
        if (signal?.aborted) throw e;
        throw classifyOCRError(e);
    }

    if (!response || typeof response.text !== "string") {
        throw new OCRError("unknown", "AI OCR service returned an invalid response");
    }

    return {
        text: response.text,
        provider: typeof response.provider === "string" ? response.provider : undefined,
        model: typeof response.model === "string" ? response.model : undefined,
    };
}

/** 在耗时步骤前后检查取消信号，已取消时抛出标准的 AbortError */
function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    if (signal.reason instanceof Error) throw signal.reason;
    throw new DOMException("Operation aborted", "AbortError");
}

/**
 * 将 OCR 错误转换为面向用户的本地化提示。
 */
export function getOCRUserMessage(error: unknown): string {
    const kind = error instanceof OCRError ? error.kind : classifyOCRError(error).kind;
    switch (kind) {
        case "not_enabled":
            return _t("neboer|ocr|error_not_enabled");
        case "too_large":
            return _t("neboer|ocr|error_too_large");
        case "invalid_image":
            return _t("neboer|ocr|error_invalid_image");
        case "unauthorized":
            return _t("neboer|ocr|error_unauthorized");
        case "rate_limited":
            return _t("neboer|ocr|error_rate_limited");
        case "server":
            return _t("neboer|ocr|error_server");
        case "unknown":
        default:
            return _t("neboer|ocr|error_unknown");
    }
}
