/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { type IContent, type MatrixEvent, type Room } from "matrix-js-sdk/src/matrix";

/** P2P 文件传输协议版本 */
export const P2P_PROTOCOL_VERSION = 1 as const;

/** 信令事件类型（均为房间时间线事件，由 matrix-js-sdk 在加密房间自动加密） */
export const P2P_EVENT_OFFER = "im.neboer.p2p.file.offer";
export const P2P_EVENT_ANSWER = "im.neboer.p2p.file.answer";
export const P2P_EVENT_CANDIDATES = "im.neboer.p2p.file.candidates";
export const P2P_EVENT_CANCEL = "im.neboer.p2p.file.cancel";

/** 所有 P2P 信令事件类型，用于时间线隐藏与未读过滤 */
export const P2P_SIGNAL_EVENT_TYPES: ReadonlySet<string> = new Set([
    P2P_EVENT_OFFER,
    P2P_EVENT_ANSWER,
    P2P_EVENT_CANDIDATES,
    P2P_EVENT_CANCEL,
]);

/** DataChannel 标签 */
export const P2P_DATACHANNEL_LABEL = "neboer-file";
/** 分块大小：32 KiB */
export const P2P_CHUNK_SIZE = 32768;
/** 发送缓冲高水位：超过 1 MiB 时暂停发送等待排空 */
export const P2P_MAX_BUFFERED_AMOUNT = 1024 * 1024;
/** 发送缓冲低水位阈值 */
export const P2P_BUFFER_LOW_WATER = 256 * 1024;
/** 本地候选者批量发送间隔 */
export const P2P_CANDIDATE_FLUSH_INTERVAL_MS = 200;
/** 本地候选者队列达到该阈值时立即 flush */
export const P2P_CANDIDATE_FLUSH_THRESHOLD = 10;
/** 收到 offer 后等待用户确认的超时时间 */
export const P2P_OFFER_TIMEOUT_MS = 120_000;
/** 连接建立（收到 answer / DataChannel open）超时时间 */
export const P2P_CONNECTION_TIMEOUT_MS = 30_000;
/** 计算 SHA-256 的最大文件大小，超过则省略 sha256 字段 */
export const P2P_SHA256_MAX_SIZE = 100 * 1024 * 1024;

/** 信令字段长度/数量上限，避免恶意事件造成内存或弹窗 DoS */
const MAX_ID_LENGTH = 128;
const MAX_DEVICE_ID_LENGTH = 255;
const MAX_FILE_NAME_LENGTH = 1024;
const MAX_SDP_LENGTH = 256 * 1024;
const MAX_CANDIDATE_LENGTH = 4096;
const MAX_CANDIDATES_PER_EVENT = 256;
const MAX_REASON_LENGTH = 256;

export interface P2PFileDescriptor {
    name: string;
    size: number;
    mime: string;
    sha256?: string;
}

export interface P2PSdpDescription {
    type: "offer" | "answer";
    sdp: string;
}

export interface P2PFileOfferEventContent {
    version: typeof P2P_PROTOCOL_VERSION;
    transfer_id: string;
    from_device_id: string;
    file: P2PFileDescriptor;
    sdp: { type: "offer"; sdp: string };
}

export interface P2PFileAnswerEventContent {
    version: typeof P2P_PROTOCOL_VERSION;
    transfer_id: string;
    from_device_id: string;
    sdp: { type: "answer"; sdp: string };
}

export interface P2PCandidatePayload {
    candidate: string;
    sdpMid: string | null;
    sdpMLineIndex: number | null;
    usernameFragment?: string | null;
}

export interface P2PFileCandidatesEventContent {
    version: typeof P2P_PROTOCOL_VERSION;
    transfer_id: string;
    from_device_id: string;
    candidates: P2PCandidatePayload[];
}

export interface P2PFileCancelEventContent {
    version: typeof P2P_PROTOCOL_VERSION;
    transfer_id: string;
    from_device_id: string;
    reason: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

function isBoundedNonEmptyString(value: unknown, maxLength: number): value is string {
    return isNonEmptyString(value) && value.length <= maxLength;
}

/** 判断事件类型是否属于 P2P 信令事件 */
export function isP2PSignalEventType(type: string): boolean {
    return P2P_SIGNAL_EVENT_TYPES.has(type);
}

/**
 * 获取事件明文内容。加密事件必须已解密（使用 getClearContent），未解密时返回 null。
 */
export function getP2PEventContent(event: MatrixEvent): IContent | null {
    if (event.isEncrypted()) {
        return event.getClearContent();
    }
    return event.getContent();
}

/** 校验 offer 事件内容结构 */
export function isP2PFileOfferContent(value: unknown): value is P2PFileOfferEventContent {
    if (!isRecord(value)) return false;
    if (value.version !== P2P_PROTOCOL_VERSION) return false;
    if (
        !isBoundedNonEmptyString(value.transfer_id, MAX_ID_LENGTH) ||
        !isBoundedNonEmptyString(value.from_device_id, MAX_DEVICE_ID_LENGTH)
    ) {
        return false;
    }

    const file = value.file;
    if (!isRecord(file)) return false;
    if (!isBoundedNonEmptyString(file.name, MAX_FILE_NAME_LENGTH)) return false;
    if (typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0) {
        return false;
    }
    if (typeof file.mime !== "string" || file.mime.length > MAX_FILE_NAME_LENGTH) return false;
    if (file.sha256 !== undefined) {
        if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(file.sha256)) return false;
    }

    const sdp = value.sdp;
    if (!isRecord(sdp) || sdp.type !== "offer" || !isBoundedNonEmptyString(sdp.sdp, MAX_SDP_LENGTH)) {
        return false;
    }

    return true;
}

/** 校验 answer 事件内容结构 */
export function isP2PFileAnswerContent(value: unknown): value is P2PFileAnswerEventContent {
    if (!isRecord(value)) return false;
    if (value.version !== P2P_PROTOCOL_VERSION) return false;
    if (
        !isBoundedNonEmptyString(value.transfer_id, MAX_ID_LENGTH) ||
        !isBoundedNonEmptyString(value.from_device_id, MAX_DEVICE_ID_LENGTH)
    ) {
        return false;
    }

    const sdp = value.sdp;
    if (!isRecord(sdp) || sdp.type !== "answer" || !isBoundedNonEmptyString(sdp.sdp, MAX_SDP_LENGTH)) {
        return false;
    }

    return true;
}

/** 校验单个 ICE 候选者结构 */
export function isP2PCandidatePayload(value: unknown): value is P2PCandidatePayload {
    if (!isRecord(value)) return false;
    if (typeof value.candidate !== "string" || value.candidate.length > MAX_CANDIDATE_LENGTH) return false;
    if (typeof value.sdpMid !== "string" && value.sdpMid !== null) return false;
    if (!(
        value.sdpMLineIndex === null ||
        (typeof value.sdpMLineIndex === "number" && Number.isInteger(value.sdpMLineIndex) && value.sdpMLineIndex >= 0)
    )) {
        return false;
    }
    // addIceCandidate 至少需要 sdpMid 或 sdpMLineIndex 之一
    if (value.sdpMid === null && value.sdpMLineIndex === null) return false;
    if (value.usernameFragment !== undefined) {
        if (typeof value.usernameFragment !== "string" && value.usernameFragment !== null) return false;
        if (typeof value.usernameFragment === "string" && value.usernameFragment.length > MAX_DEVICE_ID_LENGTH) {
            return false;
        }
    }
    return true;
}

/** 校验 candidates 事件内容结构 */
export function isP2PFileCandidatesContent(value: unknown): value is P2PFileCandidatesEventContent {
    if (!isRecord(value)) return false;
    if (value.version !== P2P_PROTOCOL_VERSION) return false;
    if (
        !isBoundedNonEmptyString(value.transfer_id, MAX_ID_LENGTH) ||
        !isBoundedNonEmptyString(value.from_device_id, MAX_DEVICE_ID_LENGTH)
    ) {
        return false;
    }
    if (!Array.isArray(value.candidates) || value.candidates.length > MAX_CANDIDATES_PER_EVENT) return false;
    return value.candidates.every((candidate) => isP2PCandidatePayload(candidate));
}

/** 校验 cancel 事件内容结构 */
export function isP2PFileCancelContent(value: unknown): value is P2PFileCancelEventContent {
    if (!isRecord(value)) return false;
    if (value.version !== P2P_PROTOCOL_VERSION) return false;
    if (
        !isBoundedNonEmptyString(value.transfer_id, MAX_ID_LENGTH) ||
        !isBoundedNonEmptyString(value.from_device_id, MAX_DEVICE_ID_LENGTH)
    ) {
        return false;
    }
    if (!isBoundedNonEmptyString(value.reason, MAX_REASON_LENGTH)) return false;
    return true;
}

/**
 * 返回符合 P2P 传输条件的房间的对端用户 ID；不合规时返回 null。
 * 合规条件：房间存在、已开启加密、恰有两名已加入成员且包含当前用户。
 */
export function getP2PPeerUserId(room: Room | null | undefined): string | null {
    if (!room) return null;

    try {
        if (!room.hasEncryptionStateEvent()) return null;
        // 先用轻量计数过滤，避免在每个房间事件上遍历成员列表
        if (room.getJoinedMemberCount() !== 2) return null;
    } catch {
        return null;
    }

    let myUserId: string | null = null;
    try {
        myUserId = room.client?.getSafeUserId() ?? null;
    } catch {
        return null;
    }
    if (!myUserId) return null;

    const joinedMembers = room.getJoinedMembers();
    if (!Array.isArray(joinedMembers) || joinedMembers.length !== 2) return null;

    const hasCurrentUser = joinedMembers.some((member) => member.userId === myUserId);
    if (!hasCurrentUser) return null;

    const peer = joinedMembers.find((member) => member.userId !== myUserId);
    if (!peer || typeof peer.userId !== "string" || peer.userId.length === 0) return null;

    return peer.userId;
}

/** 判断房间是否为合规的 P2P 文件传输房间（加密的 1:1 房间） */
export function isP2PTransferRoom(room: Room | null | undefined): boolean {
    return getP2PPeerUserId(room) !== null;
}
