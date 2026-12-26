/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React from "react";
import {
    type IRoomTimelineData,
    type MatrixClient,
    type MatrixEvent,
    type Room,
    MatrixEventEvent,
    RoomEvent,
    type TimelineEvents,
} from "matrix-js-sdk/src/matrix";
import { logger } from "matrix-js-sdk/src/logger";

import Modal from "../Modal";
import QuestionDialog from "../components/views/dialogs/QuestionDialog";
import { _t } from "../languageHandler";
import SettingsStore from "../settings/SettingsStore";
import { formatBytes } from "../utils/FormattingUtils";
import {
    getP2PEventContent,
    getP2PPeerUserId,
    isP2PFileAnswerContent,
    isP2PFileCandidatesContent,
    isP2PFileCancelContent,
    isP2PFileOfferContent,
    isP2PSignalEventType,
    P2P_BUFFER_LOW_WATER,
    P2P_CANDIDATE_FLUSH_INTERVAL_MS,
    P2P_CANDIDATE_FLUSH_THRESHOLD,
    P2P_CHUNK_SIZE,
    P2P_CONNECTION_TIMEOUT_MS,
    P2P_DATACHANNEL_LABEL,
    P2P_EVENT_ANSWER,
    P2P_EVENT_CANDIDATES,
    P2P_EVENT_CANCEL,
    P2P_EVENT_OFFER,
    P2P_MAX_BUFFERED_AMOUNT,
    P2P_OFFER_TIMEOUT_MS,
    P2P_PROTOCOL_VERSION,
    P2P_SHA256_MAX_SIZE,
    type P2PCandidatePayload,
    type P2PFileAnswerEventContent,
    type P2PFileCandidatesEventContent,
    type P2PFileCancelEventContent,
    type P2PFileOfferEventContent,
} from "./protocol";
import { computeSha256Hex, concatChunks, generateTransferId, triggerFileDownload } from "./utils";

export type P2PTransferDirection = "send" | "receive";

export type P2PTransferStatus =
    | "waiting_accept"
    | "waiting_answer"
    | "connecting"
    | "transferring"
    | "verifying"
    | "completed"
    | "failed"
    | "cancelled"
    | "rejected";

export interface P2PTransferState {
    transferId: string;
    roomId: string;
    peerUserId: string;
    direction: P2PTransferDirection;
    fileName: string;
    fileSize: number;
    mime: string;
    status: P2PTransferStatus;
    bytesTransferred: number;
    sha256?: string;
    /** 失败原因代码，供 UI 映射为可读文案 */
    error?: string;
    cancelReason?: string;
}

type TransferListener = (transferId?: string) => void;

interface InternalTransfer {
    readonly id: string;
    readonly direction: P2PTransferDirection;
    readonly roomId: string;
    readonly peerUserId: string;
    readonly localDeviceId: string;
    state: P2PTransferState;
    remoteDeviceId?: string;
    file?: File;
    offerSdp?: string;
    expectedSize: number;
    receivedChunks: ArrayBuffer[];
    /** 串行处理接收分块，避免异步 Blob 转换导致乱序/计数覆盖 */
    receiveChain: Promise<void>;
    /** 最近一次收到/发送数据的进度时间，用于停滞看门狗 */
    lastProgressAt: number;
    pc?: RTCPeerConnection;
    dc?: RTCDataChannel;
    dcOpen: boolean;
    answered: boolean;
    signalingReady: boolean;
    remoteDescriptionSet: boolean;
    drainingRemoteCandidates: boolean;
    pendingRemoteCandidates: PendingRemoteCandidate[];
    localCandidateQueue: P2PCandidatePayload[];
    candidateFlushTimer?: ReturnType<typeof setTimeout>;
    completionCleanupTimer?: ReturnType<typeof setTimeout>;
    offerTimeout?: ReturnType<typeof setTimeout>;
    connectTimeout?: ReturnType<typeof setTimeout>;
    stallTimer?: ReturnType<typeof setInterval>;
    closeConfirm?: () => void;
    bufferWaiters: Set<() => void>;
    cancelSent: boolean;
    disposed: boolean;
    cleaned: boolean;
}

interface PendingRemoteCandidate {
    fromDeviceId: string;
    candidate: RTCIceCandidateInit;
}

interface TurnServerLike {
    urls?: string[];
    username?: string;
    credential?: string;
}

const ACTIVE_STATUSES: ReadonlySet<P2PTransferStatus> = new Set([
    "waiting_accept",
    "waiting_answer",
    "connecting",
    "transferring",
    "verifying",
]);

/** 发送完成后等待 DataChannel 缓冲区排空的最长时间 */
const P2P_SEND_DRAIN_TIMEOUT_MS = 30_000;
/** 发送完成后等待对端接收/校验并关闭通道的宽限时间，避免立即关闭连接导致尾块丢失 */
const P2P_COMPLETION_GRACE_MS = 30_000;
/** 按需获取 TURN 凭证时的请求超时时间 */
const P2P_TURN_REQUEST_TIMEOUT_MS = 5_000;
/** 发送端在收到对端关闭通道后，等待可能的失败 cancel 的短宽限期 */
const P2P_SENDER_FINALIZE_DELAY_MS = 2_000;
/** 传输过程中无进度超时时间 */
const P2P_TRANSFER_IDLE_TIMEOUT_MS = 120_000;
/** 传输停滞看门狗检查间隔 */
const P2P_TRANSFER_WATCHDOG_INTERVAL_MS = 5_000;
/** 待处理远端候选上限 */
const P2P_MAX_PENDING_CANDIDATES = 512;
/** 同时等待确认的入站 offer 上限 */
const P2P_MAX_INCOMING_OFFERS = 5;
/** 接收端发送的失败类 cancel 原因，收到后应展示为 failed 而非 cancelled */
const P2P_FAILURE_CANCEL_REASONS: ReadonlySet<string> = new Set([
    "connection_failed",
    "connection_closed",
    "checksum_mismatch",
    "size_mismatch",
    "invalid_channel",
    "invalid_answer",
    "invalid_data",
    "offer_send_failed",
    "receive_failed",
    "send_failed",
]);

function isActiveStatus(status: P2PTransferStatus): boolean {
    return ACTIVE_STATUSES.has(status);
}

function isDataChannelOpen(dc: RTCDataChannel): boolean {
    // 测试/部分环境的 mock 可能不维护 readyState；未定义时视为已打开
    return dc.readyState === "open" || (dc.readyState as unknown) === undefined;
}

/**
 * P2P 文件传输管理器（单例）。
 * 负责监听房间信令事件、管理 RTCPeerConnection/DataChannel、进度状态以及超时与清理。
 */
export class FileTransferManagerClass {
    public static readonly instance = new FileTransferManagerClass();

    /** 便于通过单例访问的自身引用 */
    public readonly instance: FileTransferManagerClass = this;

    private client: MatrixClient | null = null;
    private started = false;
    private readonly transfers = new Map<string, InternalTransfer>();
    private readonly knownTransferIds = new Set<string>();
    private readonly processedEventIds = new Set<string>();
    private readonly pendingLiveEncryptedEventIds = new Set<string>();
    private readonly listeners = new Set<TransferListener>();
    private readonly progressDialogs = new Map<string, () => void>();
    private latestTransferId: string | null = null;

    /** 启动全局信令监听（幂等） */
    public start(client: MatrixClient): void {
        if (this.started && this.client === client) return;
        if (this.started || this.client) {
            this.stop();
        }
        this.client = client;
        this.started = true;
        client.on(RoomEvent.Timeline, this.onRoomTimeline);
        client.on(MatrixEventEvent.Decrypted, this.onEventDecrypted);
    }

    /** 停止监听并清理全部传输状态与定时器 */
    public stop(): void {
        const client = this.client;
        if (client) {
            client.removeListener(RoomEvent.Timeline, this.onRoomTimeline);
            client.removeListener(MatrixEventEvent.Decrypted, this.onEventDecrypted);
        }

        for (const transfer of Array.from(this.transfers.values())) {
            if (isActiveStatus(transfer.state.status)) {
                // 登出/切换客户端前尽力通知对端取消
                void this.sendCancel(transfer, "cancelled");
                this.updateTransfer(transfer, { status: "cancelled", error: "stopped" });
            }
            this.cleanupResources(transfer);
            this.closeProgressDialog(transfer.id);
        }

        this.transfers.clear();
        this.knownTransferIds.clear();
        this.processedEventIds.clear();
        this.pendingLiveEncryptedEventIds.clear();
        for (const close of Array.from(this.progressDialogs.values())) {
            try {
                close();
            } catch {
                // 忽略关闭已不存在弹窗的错误
            }
        }
        this.progressDialogs.clear();
        this.latestTransferId = null;
        this.client = null;
        this.started = false;
        this.emit();
    }

    public isStarted(): boolean {
        return this.started;
    }

    /** 订阅传输状态变化，返回取消订阅函数 */
    public subscribe(listener: TransferListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    public getTransfer(transferId: string): P2PTransferState | null {
        return this.transfers.get(transferId)?.state ?? null;
    }

    public getTransfers(): P2PTransferState[] {
        return [...this.transfers.values()].map((transfer) => transfer.state);
    }

    public getLatestTransfer(): P2PTransferState | null {
        if (!this.latestTransferId) return null;
        return this.transfers.get(this.latestTransferId)?.state ?? null;
    }

    /** 发起 P2P 文件发送；仅在合规的加密 1:1 房间中允许 */
    public async startSend(roomId: string, file: File): Promise<string | null> {
        const client = this.client;
        if (!client) {
            logger.warn("P2P transfer manager is not started");
            return null;
        }
        const room = client.getRoom(roomId);
        const peerUserId = getP2PPeerUserId(room);
        if (!room || !peerUserId) {
            logger.warn(`Refusing to start P2P transfer in unsupported room ${roomId}`);
            return null;
        }
        if (!file) return null;

        const localDeviceId = this.getLocalDeviceId(client);
        let transferId = generateTransferId();
        while (this.knownTransferIds.has(transferId) || this.transfers.has(transferId)) {
            transferId = generateTransferId();
        }
        this.rememberTransferId(transferId);

        const mime = file.type || "application/octet-stream";
        const transfer = this.createTransfer({
            id: transferId,
            direction: "send",
            roomId,
            peerUserId,
            localDeviceId,
            fileName: file.name,
            fileSize: file.size,
            mime,
            status: "waiting_answer",
        });
        transfer.file = file;
        transfer.expectedSize = file.size;
        this.transfers.set(transferId, transfer);
        this.latestTransferId = transferId;
        this.pruneTransfers();
        this.emit(transferId);
        this.openProgressDialog(transferId);

        // 小文件在 WebCrypto 可用时计算 SHA-256 供接收端校验；过大或不可用时省略
        let sha256: string | undefined;
        try {
            if (file.size <= P2P_SHA256_MAX_SIZE && globalThis.crypto?.subtle) {
                const buffer = await file.arrayBuffer();
                if (transfer.disposed) return transferId;
                sha256 = (await computeSha256Hex(buffer)) ?? undefined;
                if (sha256) {
                    this.updateTransfer(transfer, { sha256 });
                }
            }
        } catch (e) {
            logger.warn("Failed to compute P2P file checksum", e);
        }
        if (transfer.disposed) return transferId;

        let iceServers: RTCIceServer[];
        try {
            iceServers = await this.getIceServers(client);
        } catch (e) {
            logger.warn("Failed to obtain ICE servers for P2P transfer", e);
            iceServers = [];
        }
        if (transfer.disposed) return transferId;

        let pc: RTCPeerConnection;
        try {
            pc = this.createPeerConnection(transfer, iceServers);
        } catch (e) {
            logger.warn("Failed to create RTCPeerConnection for P2P send", e);
            this.failTransfer(transfer, "connection_failed", "connection_failed");
            return transferId;
        }

        try {
            const dc = pc.createDataChannel(P2P_DATACHANNEL_LABEL, { ordered: true });
            this.setupSenderDataChannel(transfer, dc);

            const offer = await pc.createOffer();
            if (transfer.disposed) return transferId;
            await pc.setLocalDescription(offer);
            if (transfer.disposed) return transferId;

            const sdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
            if (!sdp) throw new Error("Empty SDP offer");

            const fileDescriptor: P2PFileOfferEventContent["file"] = {
                name: file.name,
                size: file.size,
                mime,
            };
            if (sha256) fileDescriptor.sha256 = sha256;

            const content: P2PFileOfferEventContent = {
                version: P2P_PROTOCOL_VERSION,
                transfer_id: transferId,
                from_device_id: localDeviceId,
                file: fileDescriptor,
                sdp: { type: "offer", sdp },
            };

            await this.sendSignalEvent(client, roomId, P2P_EVENT_OFFER, content);
            if (transfer.disposed) return transferId;

            transfer.signalingReady = true;
            if (transfer.localCandidateQueue.length > 0) {
                this.flushLocalCandidates(transfer);
            }
            // 发起方等待对方接受/回答同样使用 offer 超时，连接超时在收到 answer 后再启动
            this.startOfferTimeout(transfer);
        } catch (e) {
            logger.warn("Failed to create/send P2P offer", e);
            if (!transfer.disposed) {
                this.failTransfer(transfer, "connection_failed", "offer_send_failed");
            }
        }

        return transferId;
    }

    /** 取消进行中的传输，并向对端发送 cancel 信令 */
    public cancelTransfer(transferId: string): void {
        const transfer = this.transfers.get(transferId);
        if (!transfer || transfer.disposed || !isActiveStatus(transfer.state.status)) return;

        this.clearOfferTimeout(transfer);
        this.updateTransfer(transfer, { status: "cancelled", cancelReason: "cancelled" });
        void this.sendCancel(transfer, "cancelled");
        this.cleanupResources(transfer);
    }

    // ---------------------------------------------------------------------
    // 信令监听
    // ---------------------------------------------------------------------

    private onRoomTimeline = (
        event: MatrixEvent,
        room: Room | undefined,
        toStartOfTimeline: boolean | undefined,
        removed: boolean,
        data: IRoomTimelineData,
    ): void => {
        try {
            this.handleRoomTimelineEvent(event, room, toStartOfTimeline, removed, data);
        } catch (e) {
            // 不要让单个异常影响 SDK 上其他时间线监听器
            logger.warn("Failed to process P2P room timeline event", e);
        }
    };

    private handleRoomTimelineEvent(
        event: MatrixEvent,
        room: Room | undefined,
        toStartOfTimeline: boolean | undefined,
        removed: boolean,
        data: IRoomTimelineData,
    ): void {
        if (!this.client || !room) return;
        if (removed || toStartOfTimeline || !data?.liveEvent) return;

        // 忽略自己（含本设备）发出的事件，避免处理本地回显或其他设备发起的传输
        const sender = event.getSender();
        if (sender && sender === this.client.getUserId()) return;
        // 仅已加密的 1:1 房间可能承载 P2P 信令，避免对无关房间的每条加密消息触发解密
        if (!getP2PPeerUserId(room)) return;

        // 仅信任加密后的信令事件；拒绝在加密房间内伪造的明文自定义事件
        if (!event.isEncrypted()) {
            logger.warn("Ignoring unencrypted P2P signalling event in encrypted room");
            return;
        }

        // 未解密或解密失败（失败时 SDK 会填充占位 clearContent）都先登记，等待后续重试成功
        if (event.getClearContent() === null || event.isDecryptionFailure()) {
            const eventId = event.getId();
            if (eventId) {
                this.trackPendingEncryptedEvent(eventId);
            }
            if (typeof this.client.decryptEventIfNeeded === "function") {
                void this.client.decryptEventIfNeeded(event).catch((e) => {
                    logger.warn("Failed to decrypt P2P signalling event", e);
                });
            }
            return;
        }

        this.processSignalingEvent(event, room);
    }

    private onEventDecrypted = (event: MatrixEvent): void => {
        if (!this.client || event.isDecryptionFailure()) return;
        const eventId = event.getId();
        if (!eventId || !this.pendingLiveEncryptedEventIds.has(eventId)) return;
        const roomId = event.getRoomId();
        const room = roomId ? this.client.getRoom(roomId) : null;
        // 房间尚未就绪时保留 pending，等待后续可用事件
        if (!room) return;
        this.pendingLiveEncryptedEventIds.delete(eventId);
        this.processSignalingEvent(event, room);
    };

    private trackPendingEncryptedEvent(eventId: string): void {
        if (this.pendingLiveEncryptedEventIds.size >= 1000) {
            const oldest = this.pendingLiveEncryptedEventIds.values().next().value;
            if (oldest) this.pendingLiveEncryptedEventIds.delete(oldest);
        }
        this.pendingLiveEncryptedEventIds.add(eventId);
    }

    private processSignalingEvent(event: MatrixEvent, room: Room): void {
        const client = this.client;
        if (!client) return;

        if (!event.isEncrypted()) return;

        const type = event.getType();
        if (!isP2PSignalEventType(type)) return;

        const eventId = event.getId();
        if (eventId && this.processedEventIds.has(eventId)) return;

        const content = getP2PEventContent(event);
        // 加密事件尚未解密时忽略，等待 Decrypted 事件后处理
        if (!content) return;

        // 房间必须合规，且事件发送者必须是房间对端
        const peerUserId = getP2PPeerUserId(room);
        if (!peerUserId) return;
        const sender = event.getSender();
        if (!sender || sender !== peerUserId) return;
        let myUserId: string;
        try {
            myUserId = client.getSafeUserId();
        } catch {
            return;
        }
        if (sender === myUserId) return;

        // 仅在房间/发送者校验通过后记录事件 ID，避免瞬时校验失败永久消费事件
        if (eventId) {
            this.processedEventIds.add(eventId);
            if (this.processedEventIds.size > 2000) {
                const oldest = this.processedEventIds.values().next().value;
                if (oldest) this.processedEventIds.delete(oldest);
            }
        }

        const localDeviceId = this.getLocalDeviceId(client);
        const isSelfDevice = (fromDeviceId: string): boolean =>
            fromDeviceId === client.getDeviceId() || fromDeviceId === localDeviceId;

        switch (type) {
            case P2P_EVENT_OFFER: {
                if (!isP2PFileOfferContent(content) || isSelfDevice(content.from_device_id)) return;
                this.handleIncomingOffer(room, content, peerUserId, localDeviceId);
                break;
            }
            case P2P_EVENT_ANSWER: {
                if (!isP2PFileAnswerContent(content) || isSelfDevice(content.from_device_id)) return;
                void this.handleAnswerEvent(content, peerUserId);
                break;
            }
            case P2P_EVENT_CANDIDATES: {
                if (!isP2PFileCandidatesContent(content) || isSelfDevice(content.from_device_id)) return;
                this.handleRemoteCandidates(content, peerUserId);
                break;
            }
            case P2P_EVENT_CANCEL: {
                if (!isP2PFileCancelContent(content) || isSelfDevice(content.from_device_id)) return;
                this.handleRemoteCancel(content, peerUserId);
                break;
            }
        }
    }

    // ---------------------------------------------------------------------
    // 接收端流程
    // ---------------------------------------------------------------------

    private handleIncomingOffer(
        room: Room,
        offer: P2PFileOfferEventContent,
        peerUserId: string,
        localDeviceId: string,
    ): void {
        if (this.knownTransferIds.has(offer.transfer_id) || this.transfers.has(offer.transfer_id)) {
            return; // 已处理/已接受/已完成的 transfer_id 不再弹窗
        }
        const pendingOffers = Array.from(this.transfers.values()).filter(
            (item) => item.state.status === "waiting_accept",
        ).length;
        if (pendingOffers >= P2P_MAX_INCOMING_OFFERS) {
            logger.warn("Too many pending incoming P2P offers; ignoring new offer");
            this.rememberTransferId(offer.transfer_id);
            return;
        }
        this.rememberTransferId(offer.transfer_id);

        const transfer = this.createTransfer({
            id: offer.transfer_id,
            direction: "receive",
            roomId: room.roomId,
            peerUserId,
            localDeviceId,
            fileName: offer.file.name,
            fileSize: offer.file.size,
            mime: offer.file.mime,
            sha256: offer.file.sha256,
            status: "waiting_accept",
        });
        transfer.remoteDeviceId = offer.from_device_id;
        transfer.offerSdp = offer.sdp.sdp;
        transfer.expectedSize = offer.file.size;

        this.transfers.set(transfer.id, transfer);
        this.latestTransferId = transfer.id;
        this.pruneTransfers();
        this.emit(transfer.id);

        this.startOfferTimeout(transfer);
        this.showOfferConfirmation(transfer, offer, peerUserId);
    }

    private startOfferTimeout(transfer: InternalTransfer): void {
        this.clearOfferTimeout(transfer);
        transfer.offerTimeout = setTimeout(() => {
            transfer.offerTimeout = undefined;
            if (transfer.disposed) return;
            const status = transfer.state.status;
            // 接收方等待用户确认，发起方等待 answer，两者都受 offer 超时保护
            if (status !== "waiting_accept" && status !== "waiting_answer") return;
            this.failTransfer(transfer, "timeout", "offer_timeout");
        }, P2P_OFFER_TIMEOUT_MS);
    }

    private clearOfferTimeout(transfer: InternalTransfer): void {
        if (transfer.offerTimeout !== undefined) {
            clearTimeout(transfer.offerTimeout);
            transfer.offerTimeout = undefined;
        }
    }

    private showOfferConfirmation(
        transfer: InternalTransfer,
        offer: P2PFileOfferEventContent,
        peerUserId: string,
    ): void {
        const description = React.createElement(
            "div",
            null,
            React.createElement(
                "p",
                null,
                _t("neboer|p2p|incoming_description", {
                    sender: peerUserId,
                    fileName: offer.file.name,
                    size: formatBytes(offer.file.size),
                }),
            ),
            React.createElement("p", null, _t("neboer|p2p|incoming_warning")),
        );

        try {
            const handle = Modal.createDialog(QuestionDialog, {
                title: _t("neboer|p2p|incoming_title"),
                description,
                button: _t("neboer|p2p|accept"),
                cancelButton: _t("neboer|p2p|reject"),
            });
            transfer.closeConfirm = () => {
                try {
                    handle.close();
                } catch (e) {
                    logger.warn("Failed to close P2P offer dialog", e);
                }
            };
            void handle.finished
                .then(([accepted]) => {
                    this.handleOfferConfirmation(transfer, accepted === true);
                })
                .catch((e) => {
                    logger.warn("P2P offer dialog failed", e);
                });
        } catch (e) {
            logger.warn("Failed to show P2P incoming offer dialog", e);
        }
    }

    private handleOfferConfirmation(transfer: InternalTransfer, accepted: boolean): void {
        if (transfer.disposed || transfer.state.status !== "waiting_accept") return;
        transfer.closeConfirm = undefined;
        this.clearOfferTimeout(transfer);

        if (accepted) {
            void this.acceptIncomingTransfer(transfer);
        } else {
            this.rejectIncomingTransfer(transfer);
        }
    }

    private rejectIncomingTransfer(transfer: InternalTransfer): void {
        if (transfer.disposed || transfer.state.status !== "waiting_accept") return;
        this.updateTransfer(transfer, { status: "rejected", cancelReason: "rejected" });
        void this.sendCancel(transfer, "rejected");
        this.cleanupResources(transfer);
    }

    private async acceptIncomingTransfer(transfer: InternalTransfer): Promise<void> {
        const client = this.client;
        if (!client || transfer.disposed || transfer.state.status !== "waiting_accept") return;

        this.updateTransfer(transfer, { status: "connecting" });
        this.openProgressDialog(transfer.id);

        let iceServers: RTCIceServer[];
        try {
            iceServers = await this.getIceServers(client);
        } catch (e) {
            logger.warn("Failed to obtain ICE servers for P2P receive", e);
            iceServers = [];
        }
        if (transfer.disposed) return;

        let pc: RTCPeerConnection;
        try {
            pc = this.createPeerConnection(transfer, iceServers);
        } catch (e) {
            logger.warn("Failed to create RTCPeerConnection for P2P receive", e);
            this.failTransfer(transfer, "connection_failed", "connection_failed");
            return;
        }

        pc.ondatachannel = (event: RTCDataChannelEvent) => {
            this.handleIncomingDataChannel(transfer, event);
        };

        try {
            await pc.setRemoteDescription({ type: "offer", sdp: transfer.offerSdp ?? "" });
            if (transfer.disposed) return;

            const answer = await pc.createAnswer();
            if (transfer.disposed) return;
            await pc.setLocalDescription(answer);
            if (transfer.disposed) return;

            // 等本地描述设置完成后再加入远端候选，兼容部分浏览器对 addIceCandidate 的实现
            transfer.remoteDescriptionSet = true;
            void this.drainRemoteCandidates(transfer);
            this.startConnectionTimeout(transfer);

            const sdp = pc.localDescription?.sdp ?? answer.sdp ?? "";
            if (!sdp) throw new Error("Empty SDP answer");

            const content: P2PFileAnswerEventContent = {
                version: P2P_PROTOCOL_VERSION,
                transfer_id: transfer.id,
                from_device_id: transfer.localDeviceId,
                sdp: { type: "answer", sdp },
            };
            await this.sendSignalEvent(client, transfer.roomId, P2P_EVENT_ANSWER, content);
            if (transfer.disposed) return;

            transfer.signalingReady = true;
            if (transfer.localCandidateQueue.length > 0) {
                this.flushLocalCandidates(transfer);
            }
        } catch (e) {
            logger.warn("Failed to accept P2P transfer", e);
            if (!transfer.disposed) {
                this.failTransfer(transfer, "connection_failed", "invalid_answer");
            }
        }
    }

    private handleIncomingDataChannel(transfer: InternalTransfer, event: RTCDataChannelEvent): void {
        if (transfer.disposed) return;
        const dc = event.channel;
        if (!dc) return;

        if (dc.label !== P2P_DATACHANNEL_LABEL) {
            try {
                dc.close();
            } catch {
                // 忽略关闭错误
            }
            this.failTransfer(transfer, "invalid_channel", "invalid_channel");
            return;
        }

        if (transfer.dc) {
            try {
                dc.close();
            } catch {
                // 忽略重复通道
            }
            return;
        }

        this.setupReceiverDataChannel(transfer, dc);
    }

    private setupReceiverDataChannel(transfer: InternalTransfer, dc: RTCDataChannel): void {
        transfer.dc = dc;
        dc.binaryType = "arraybuffer";
        try {
            dc.bufferedAmountLowThreshold = P2P_BUFFER_LOW_WATER;
        } catch {
            // 某些实现不允许设置
        }

        dc.onopen = () => {
            if (transfer.disposed) return;
            this.handleDataChannelOpen(transfer);
        };
        dc.onmessage = (event: MessageEvent) => {
            if (transfer.disposed) return;
            const raw = event.data;
            // 串行化处理，避免 Blob 分支异步转换导致分块乱序或计数覆写
            transfer.receiveChain = transfer.receiveChain
                .then(async () => {
                    if (!transfer.disposed) await this.handleReceivedData(transfer, raw);
                })
                .catch((e) => {
                    logger.warn("Failed to process P2P DataChannel message", e);
                    if (!transfer.disposed) {
                        this.failTransfer(transfer, "connection_failed", "receive_failed");
                    }
                });
        };
        dc.onerror = (event: Event) => {
            if (transfer.disposed) return;
            logger.warn("P2P DataChannel error", event);
            this.failTransfer(transfer, "connection_failed", "connection_failed");
        };
        dc.onclose = () => {
            if (transfer.disposed) return;
            const status = transfer.state.status;
            if (status === "completed" || status === "verifying" || status === "cancelled" || status === "failed") {
                return;
            }
            this.failTransfer(transfer, "connection_failed", "connection_closed");
        };
    }

    private async handleReceivedData(transfer: InternalTransfer, data: unknown): Promise<void> {
        if (transfer.disposed) return;

        let buffer: ArrayBuffer;
        if (data instanceof ArrayBuffer) {
            buffer = data;
        } else if (ArrayBuffer.isView(data)) {
            // 复制一份独立的 ArrayBuffer，兼容底层为 SharedArrayBuffer 的视图
            const copy = new Uint8Array(data.byteLength);
            copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            buffer = copy.buffer;
        } else if (typeof Blob !== "undefined" && data instanceof Blob) {
            try {
                buffer = await data.arrayBuffer();
            } catch (e) {
                logger.warn("Failed to read P2P DataChannel Blob chunk", e);
                this.failTransfer(transfer, "connection_failed", "receive_failed");
                return;
            }
            if (transfer.disposed) return;
        } else {
            this.failTransfer(transfer, "invalid_data", "invalid_data");
            return;
        }

        if (transfer.state.status !== "transferring") {
            if (transfer.state.status === "verifying" || transfer.state.status === "completed") {
                this.failTransfer(transfer, "size_mismatch", "size_mismatch");
            }
            return;
        }

        const received = transfer.state.bytesTransferred;
        if (received + buffer.byteLength > transfer.expectedSize) {
            this.failTransfer(transfer, "size_mismatch", "size_mismatch");
            return;
        }

        transfer.receivedChunks.push(buffer);
        const newReceived = received + buffer.byteLength;
        transfer.lastProgressAt = Date.now();

        if (newReceived === transfer.expectedSize) {
            this.updateTransfer(transfer, { status: "verifying", bytesTransferred: newReceived });
            await this.verifyAndFinishReceive(transfer);
        } else {
            this.updateTransfer(transfer, { bytesTransferred: newReceived });
        }
    }

    private async verifyAndFinishReceive(transfer: InternalTransfer): Promise<void> {
        if (transfer.disposed) return;
        try {
            if (transfer.state.sha256) {
                const data = concatChunks(transfer.receivedChunks, transfer.expectedSize);
                const digest = await computeSha256Hex(data);
                if (transfer.disposed) return;
                if (digest === null) {
                    // WebCrypto 不可用时无法校验，跳过而不是误判文件损坏
                    logger.warn("WebCrypto unavailable; skipping P2P SHA-256 verification");
                } else if (digest.toLowerCase() !== transfer.state.sha256.toLowerCase()) {
                    this.failTransfer(transfer, "checksum_mismatch", "checksum_mismatch");
                    return;
                }
            }

            const blob = new Blob(transfer.receivedChunks, {
                type: transfer.state.mime || "application/octet-stream",
            });
            triggerFileDownload(blob, transfer.state.fileName);
            transfer.receivedChunks = [];

            this.updateTransfer(transfer, {
                status: "completed",
                bytesTransferred: transfer.expectedSize,
            });
            this.cleanupResources(transfer);
        } catch (e) {
            logger.warn("Failed to verify/finish P2P receive", e);
            if (!transfer.disposed) {
                this.failTransfer(transfer, "connection_failed", "receive_failed");
            }
        }
    }

    // ---------------------------------------------------------------------
    // 发送端流程
    // ---------------------------------------------------------------------

    private setupSenderDataChannel(transfer: InternalTransfer, dc: RTCDataChannel): void {
        transfer.dc = dc;
        dc.binaryType = "arraybuffer";
        try {
            dc.bufferedAmountLowThreshold = P2P_BUFFER_LOW_WATER;
        } catch {
            // 某些实现不允许设置
        }

        dc.onopen = () => {
            if (transfer.disposed) return;
            this.handleDataChannelOpen(transfer);
        };
        dc.onmessage = () => {
            // 发送端不期望收到业务数据；忽略
        };
        dc.onerror = (event: Event) => {
            if (transfer.disposed) return;
            if (transfer.state.status === "completed") return;
            logger.warn("P2P DataChannel error", event);
            this.failTransfer(transfer, "connection_failed", "connection_failed");
        };
        dc.onclose = () => {
            if (transfer.disposed) return;
            if (transfer.state.status === "completed") {
                // 对端接收/校验完成后会关闭通道，此时可以安全清理本端资源
                this.clearCompletionCleanupTimer(transfer);
                this.cleanupResources(transfer);
                return;
            }
            if (transfer.state.status === "verifying") {
                // 对端已完成或失败后关闭通道；先短暂等待可能的失败 cancel
                this.scheduleSenderFinalize(transfer);
                return;
            }
            this.failTransfer(transfer, "connection_failed", "connection_closed");
        };
    }

    private handleDataChannelOpen(transfer: InternalTransfer): void {
        if (transfer.disposed) return;
        transfer.dcOpen = true;
        this.clearConnectionTimeout(transfer);
        transfer.lastProgressAt = Date.now();
        this.startTransferWatchdog(transfer);
        this.updateTransfer(transfer, { status: "transferring" });

        if (transfer.direction === "send") {
            void this.sendFileChunks(transfer);
        } else if (transfer.expectedSize === 0) {
            this.updateTransfer(transfer, { status: "verifying" });
            void this.verifyAndFinishReceive(transfer);
        }
    }

    private async sendFileChunks(transfer: InternalTransfer): Promise<void> {
        const file = transfer.file;
        const dc = transfer.dc;
        if (!file || !dc || transfer.disposed) return;

        const total = file.size;
        let offset = 0;

        try {
            while (offset < total) {
                if (transfer.disposed) return;
                if (!isDataChannelOpen(dc)) {
                    this.failTransfer(transfer, "connection_failed", "connection_closed");
                    return;
                }

                await this.waitForBufferCapacity(transfer, dc, P2P_MAX_BUFFERED_AMOUNT);
                if (transfer.disposed) return;
                if (!isDataChannelOpen(dc)) {
                    this.failTransfer(transfer, "connection_failed", "connection_closed");
                    return;
                }

                const end = Math.min(offset + P2P_CHUNK_SIZE, total);
                const chunk = await file.slice(offset, end).arrayBuffer();
                if (transfer.disposed) return;
                if (transfer.dc !== dc || !isDataChannelOpen(dc)) {
                    this.failTransfer(transfer, "connection_failed", "connection_closed");
                    return;
                }

                dc.send(chunk);
                offset = end;
                transfer.lastProgressAt = Date.now();
                this.updateTransfer(transfer, { bytesTransferred: offset });
            }

            if (transfer.disposed) return;
            // 数据已全部写入发送缓冲；等待排空并等对端关闭通道后再标记完成（v1 无应用层 ACK）
            this.updateTransfer(transfer, { status: "verifying", bytesTransferred: total });
            this.scheduleCompletionCleanup(transfer, dc);
        } catch (e) {
            if (transfer.disposed) return;
            logger.warn("Failed to send P2P file chunks", e);
            this.failTransfer(transfer, "connection_failed", "send_failed");
        }
    }

    /** 等待发送缓冲区排空；对端先关闭 DataChannel 时由 onclose 进入完成确认流程 */
    private scheduleCompletionCleanup(transfer: InternalTransfer, dc: RTCDataChannel): void {
        if (transfer.disposed || transfer.state.status !== "verifying") return;
        this.clearCompletionCleanupTimer(transfer);
        void this.waitForBufferedAmountDrain(transfer, dc).then((result) => {
            if (transfer.disposed || transfer.state.status !== "verifying") return;
            if (result === "timeout") {
                // 缓冲区长时间无法排空，不能当作成功
                this.failTransfer(transfer, "send_failed", "send_failed");
                return;
            }
            if (result === "closed") {
                this.scheduleSenderFinalize(transfer);
                return;
            }
            // 排空后等待对端关闭通道（或失败 cancel）；超时则视为失败
            transfer.completionCleanupTimer = setTimeout(() => {
                transfer.completionCleanupTimer = undefined;
                if (transfer.disposed || transfer.state.status !== "verifying") return;
                this.failTransfer(transfer, "connection_timeout", "connection_timeout");
            }, P2P_COMPLETION_GRACE_MS);
        });
    }

    /** 对端关闭通道后短暂等待失败 cancel，再标记发送完成并清理 */
    private scheduleSenderFinalize(transfer: InternalTransfer): void {
        if (transfer.disposed || transfer.state.status !== "verifying") return;
        this.clearCompletionCleanupTimer(transfer);
        transfer.completionCleanupTimer = setTimeout(() => {
            transfer.completionCleanupTimer = undefined;
            if (transfer.disposed || transfer.state.status !== "verifying") return;
            this.updateTransfer(transfer, { status: "completed", bytesTransferred: transfer.expectedSize });
            this.cleanupResources(transfer);
        }, P2P_SENDER_FINALIZE_DELAY_MS);
    }

    private clearCompletionCleanupTimer(transfer: InternalTransfer): void {
        if (transfer.completionCleanupTimer !== undefined) {
            clearTimeout(transfer.completionCleanupTimer);
            transfer.completionCleanupTimer = undefined;
        }
    }

    /** 轮询等待 bufferedAmount 归零，并区分排空、超时、通道关闭/取消 */
    private waitForBufferedAmountDrain(
        transfer: InternalTransfer,
        dc: RTCDataChannel,
    ): Promise<"drained" | "timeout" | "closed"> {
        if (transfer.disposed || !isDataChannelOpen(dc)) {
            return Promise.resolve("closed");
        }
        if ((dc.bufferedAmount ?? 0) <= 0) {
            return Promise.resolve("drained");
        }
        return new Promise((resolve) => {
            const startedAt = Date.now();
            const timer = setInterval(() => {
                if (transfer.disposed || !isDataChannelOpen(dc)) {
                    clearInterval(timer);
                    resolve("closed");
                    return;
                }
                if ((dc.bufferedAmount ?? 0) <= 0) {
                    clearInterval(timer);
                    resolve("drained");
                    return;
                }
                if (Date.now() - startedAt >= P2P_SEND_DRAIN_TIMEOUT_MS) {
                    clearInterval(timer);
                    resolve("timeout");
                }
            }, 50);
        });
    }

    private startTransferWatchdog(transfer: InternalTransfer): void {
        if (transfer.stallTimer !== undefined) return;
        transfer.stallTimer = setInterval(() => {
            if (transfer.disposed) return;
            if (transfer.state.status !== "transferring") return;
            if (Date.now() - transfer.lastProgressAt >= P2P_TRANSFER_IDLE_TIMEOUT_MS) {
                this.failTransfer(transfer, "connection_timeout", "connection_timeout");
            }
        }, P2P_TRANSFER_WATCHDOG_INTERVAL_MS);
    }

    private clearTransferWatchdog(transfer: InternalTransfer): void {
        if (transfer.stallTimer !== undefined) {
            clearInterval(transfer.stallTimer);
            transfer.stallTimer = undefined;
        }
    }

    private waitForBufferCapacity(transfer: InternalTransfer, dc: RTCDataChannel, limit: number): Promise<void> {
        if ((dc.bufferedAmount ?? 0) <= limit) return Promise.resolve();

        return new Promise<void>((resolve, reject) => {
            let settled = false;
            let pollTimer: ReturnType<typeof setInterval> | undefined;

            const cleanup = (): void => {
                dc.removeEventListener?.("bufferedamountlow", onLow);
                if (pollTimer !== undefined) {
                    clearInterval(pollTimer);
                    pollTimer = undefined;
                }
                transfer.bufferWaiters.delete(cancelWait);
            };
            const succeed = (): void => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
            };
            const fail = (): void => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(new Error("P2P transfer aborted"));
            };
            const check = (): void => {
                if (transfer.disposed || !isDataChannelOpen(dc)) {
                    fail();
                    return;
                }
                if ((dc.bufferedAmount ?? 0) <= limit) {
                    succeed();
                }
            };
            const onLow = (): void => check();
            const cancelWait = (): void => fail();

            transfer.bufferWaiters.add(cancelWait);
            dc.addEventListener?.("bufferedamountlow", onLow);
            // 轮询兜底，避免浏览器未触发 bufferedamountlow
            pollTimer = setInterval(check, 50);
            check();
        });
    }

    // ---------------------------------------------------------------------
    // answer / candidates / cancel 处理
    // ---------------------------------------------------------------------

    private async handleAnswerEvent(content: P2PFileAnswerEventContent, peerUserId: string): Promise<void> {
        const transfer = this.transfers.get(content.transfer_id);
        if (!transfer || transfer.disposed) return;
        if (transfer.direction !== "send" || transfer.peerUserId !== peerUserId) return;
        if (transfer.state.status !== "waiting_answer" && transfer.state.status !== "connecting") return;
        if (transfer.answered) return;
        if (transfer.remoteDeviceId && transfer.remoteDeviceId !== content.from_device_id) return;
        const pc = transfer.pc;
        if (!pc) return;

        transfer.remoteDeviceId = content.from_device_id;
        transfer.answered = true;
        this.clearOfferTimeout(transfer);
        this.updateTransfer(transfer, { status: "connecting" });
        this.startConnectionTimeout(transfer);

        try {
            await pc.setRemoteDescription({ type: "answer", sdp: content.sdp.sdp });
            if (transfer.disposed) return;
            transfer.remoteDescriptionSet = true;
            void this.drainRemoteCandidates(transfer);
        } catch (e) {
            logger.warn("Failed to apply P2P answer", e);
            if (!transfer.disposed) {
                this.failTransfer(transfer, "connection_failed", "invalid_answer");
            }
        }
    }

    private handleRemoteCandidates(content: P2PFileCandidatesEventContent, peerUserId: string): void {
        const transfer = this.transfers.get(content.transfer_id);
        if (!transfer || transfer.disposed) return;
        if (transfer.peerUserId !== peerUserId) return;
        // from_device_id 必须与已记录的远端设备一致；发起方在 answer 到达前不绑定设备，只缓存
        if (transfer.remoteDeviceId && content.from_device_id !== transfer.remoteDeviceId) return;
        if (content.candidates.length === 0) return;
        if (transfer.pendingRemoteCandidates.length + content.candidates.length > P2P_MAX_PENDING_CANDIDATES) {
            logger.warn("Too many pending P2P ICE candidates; dropping candidates");
            return;
        }

        const candidates: PendingRemoteCandidate[] = content.candidates.map((candidate) => {
            const init: RTCIceCandidateInit = {
                candidate: candidate.candidate,
                sdpMid: candidate.sdpMid,
                sdpMLineIndex: candidate.sdpMLineIndex,
            };
            if (candidate.usernameFragment !== undefined) {
                init.usernameFragment = candidate.usernameFragment;
            }
            return { fromDeviceId: content.from_device_id, candidate: init };
        });

        transfer.pendingRemoteCandidates.push(...candidates);
        if (transfer.remoteDescriptionSet) {
            void this.drainRemoteCandidates(transfer);
        }
    }

    private async drainRemoteCandidates(transfer: InternalTransfer): Promise<void> {
        if (transfer.drainingRemoteCandidates) return;
        transfer.drainingRemoteCandidates = true;
        try {
            while (
                !transfer.disposed &&
                transfer.remoteDescriptionSet &&
                transfer.pc &&
                transfer.pendingRemoteCandidates.length > 0
            ) {
                const entry = transfer.pendingRemoteCandidates.shift();
                if (!entry) break;
                // answer 确定远端设备后，丢弃其他设备缓存的候选
                if (transfer.remoteDeviceId && entry.fromDeviceId !== transfer.remoteDeviceId) {
                    continue;
                }
                try {
                    await transfer.pc.addIceCandidate(entry.candidate);
                } catch (e) {
                    logger.warn("Failed to add remote ICE candidate for P2P transfer", e);
                }
            }
        } finally {
            transfer.drainingRemoteCandidates = false;
        }
    }

    private handleLocalIceCandidate(transfer: InternalTransfer, event: RTCPeerConnectionIceEvent): void {
        if (transfer.disposed) return;
        const candidate = event.candidate;
        if (!candidate) return;

        const payload: P2PCandidatePayload = {
            candidate: candidate.candidate,
            sdpMid: candidate.sdpMid ?? null,
            sdpMLineIndex: candidate.sdpMLineIndex ?? null,
        };
        if (candidate.usernameFragment !== null && candidate.usernameFragment !== undefined) {
            payload.usernameFragment = candidate.usernameFragment;
        }

        transfer.localCandidateQueue.push(payload);
        if (transfer.signalingReady) {
            this.scheduleLocalCandidateFlush(transfer);
        }
    }

    private scheduleLocalCandidateFlush(transfer: InternalTransfer): void {
        if (transfer.disposed || !transfer.signalingReady) return;
        if (transfer.localCandidateQueue.length >= P2P_CANDIDATE_FLUSH_THRESHOLD) {
            this.flushLocalCandidates(transfer);
            return;
        }
        if (transfer.candidateFlushTimer !== undefined) return;
        transfer.candidateFlushTimer = setTimeout(() => {
            transfer.candidateFlushTimer = undefined;
            this.flushLocalCandidates(transfer);
        }, P2P_CANDIDATE_FLUSH_INTERVAL_MS);
    }

    private flushLocalCandidates(transfer: InternalTransfer): void {
        if (transfer.candidateFlushTimer !== undefined) {
            clearTimeout(transfer.candidateFlushTimer);
            transfer.candidateFlushTimer = undefined;
        }
        if (transfer.disposed || !transfer.signalingReady) return;
        const client = this.client;
        if (!client || transfer.localCandidateQueue.length === 0) return;

        const candidates = transfer.localCandidateQueue.splice(0, transfer.localCandidateQueue.length);
        const content: P2PFileCandidatesEventContent = {
            version: P2P_PROTOCOL_VERSION,
            transfer_id: transfer.id,
            from_device_id: transfer.localDeviceId,
            candidates,
        };
        void this.sendSignalEvent(client, transfer.roomId, P2P_EVENT_CANDIDATES, content).catch((e) => {
            logger.warn("Failed to send P2P ICE candidates", e);
        });
    }

    private handleRemoteCancel(content: P2PFileCancelEventContent, peerUserId: string): void {
        const transfer = this.transfers.get(content.transfer_id);
        if (!transfer || transfer.disposed) return;
        if (transfer.peerUserId !== peerUserId) return;
        if (transfer.remoteDeviceId && content.from_device_id !== transfer.remoteDeviceId) return;

        const reason = content.reason;
        // 发送端已发完但仍在清理宽限期内时，若收到对端失败 cancel（如校验失败），同步展示失败
        if (transfer.direction === "send" && transfer.state.status === "completed") {
            this.clearOfferTimeout(transfer);
            this.updateTransfer(transfer, { status: "failed", error: reason, cancelReason: reason });
            this.cleanupResources(transfer);
            return;
        }
        if (!isActiveStatus(transfer.state.status)) return;

        this.clearOfferTimeout(transfer);

        if (reason === "rejected") {
            this.updateTransfer(transfer, { status: "rejected", cancelReason: reason });
        } else if (reason === "timeout" || reason === "connection_timeout" || P2P_FAILURE_CANCEL_REASONS.has(reason)) {
            this.updateTransfer(transfer, { status: "failed", error: reason, cancelReason: reason });
        } else {
            this.updateTransfer(transfer, { status: "cancelled", cancelReason: reason });
        }
        this.cleanupResources(transfer);
    }

    // ---------------------------------------------------------------------
    // 连接、超时与清理
    // ---------------------------------------------------------------------

    private async getIceServers(client: MatrixClient): Promise<RTCIceServer[]> {
        let servers: TurnServerLike[] = [];

        try {
            const current = client.getTurnServers();
            if (Array.isArray(current) && current.length > 0) {
                servers = current.map((server) => ({
                    urls: server.urls,
                    username: server.username,
                    credential: server.credential,
                }));
            }
        } catch (e) {
            logger.warn("Failed to read TURN servers for P2P transfer", e);
        }

        // 优先使用 getTurnServers，为空时尝试按需请求 turnServer（失败静默降级为空列表）
        if (servers.length === 0 && typeof client.turnServer === "function") {
            try {
                const response = await this.withTimeout(client.turnServer(), P2P_TURN_REQUEST_TIMEOUT_MS);
                if (response && Array.isArray(response.uris) && response.uris.length > 0) {
                    servers = [
                        {
                            urls: response.uris,
                            username: response.username,
                            credential: response.password,
                        },
                    ];
                }
            } catch (e) {
                logger.warn("Failed to fetch TURN server for P2P transfer; continuing without TURN", e);
            }
        }

        const iceServers: RTCIceServer[] = [];
        for (const server of servers) {
            const urls = Array.isArray(server.urls)
                ? server.urls.filter((url) => typeof url === "string" && url.length > 0)
                : [];
            if (urls.length === 0) continue;
            const iceServer: RTCIceServer = { urls };
            if (typeof server.username === "string") iceServer.username = server.username;
            if (typeof server.credential === "string") iceServer.credential = server.credential;
            iceServers.push(iceServer);
        }
        return iceServers;
    }

    private async withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                promise,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error("Operation timed out")), timeoutMs);
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }

    private createPeerConnection(transfer: InternalTransfer, iceServers: RTCIceServer[]): RTCPeerConnection {
        // 尊重“允许 1:1 通话 P2P”隐私设置：关闭时只使用 TURN 中继，避免暴露本机 IP
        let iceTransportPolicy: RTCIceTransportPolicy = "all";
        try {
            if (SettingsStore.getValue("webRtcAllowPeerToPeer") === false) {
                iceTransportPolicy = "relay";
            }
        } catch (e) {
            logger.warn("Failed to read P2P privacy setting; defaulting to all ICE candidates", e);
        }
        const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy });
        transfer.pc = pc;

        pc.onicecandidate = (event: RTCPeerConnectionIceEvent) => {
            this.handleLocalIceCandidate(transfer, event);
        };
        pc.onconnectionstatechange = () => {
            if (transfer.disposed || transfer.pc !== pc) return;
            if (pc.connectionState === "failed" || pc.connectionState === "closed") {
                if (isActiveStatus(transfer.state.status)) {
                    this.failTransfer(transfer, "connection_failed", "connection_failed");
                }
            }
        };
        pc.oniceconnectionstatechange = () => {
            if (transfer.disposed || transfer.pc !== pc) return;
            if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed") {
                if (isActiveStatus(transfer.state.status)) {
                    this.failTransfer(transfer, "connection_failed", "connection_failed");
                }
            }
        };
        return pc;
    }

    private startConnectionTimeout(transfer: InternalTransfer): void {
        if (transfer.dcOpen || transfer.disposed) return;
        this.clearConnectionTimeout(transfer);
        transfer.connectTimeout = setTimeout(() => {
            transfer.connectTimeout = undefined;
            if (transfer.disposed || transfer.dcOpen) return;
            if (transfer.state.status === "waiting_answer" || transfer.state.status === "connecting") {
                this.failTransfer(transfer, "connection_timeout", "connection_timeout");
            }
        }, P2P_CONNECTION_TIMEOUT_MS);
    }

    private clearConnectionTimeout(transfer: InternalTransfer): void {
        if (transfer.connectTimeout !== undefined) {
            clearTimeout(transfer.connectTimeout);
            transfer.connectTimeout = undefined;
        }
    }

    private failTransfer(transfer: InternalTransfer, cancelReason: string, errorCode: string): void {
        if (transfer.disposed || !isActiveStatus(transfer.state.status)) return;
        this.clearOfferTimeout(transfer);
        this.updateTransfer(transfer, { status: "failed", error: errorCode, cancelReason });
        void this.sendCancel(transfer, cancelReason);
        this.cleanupResources(transfer);
    }

    private async sendCancel(transfer: InternalTransfer, reason: string): Promise<void> {
        if (transfer.cancelSent) return;
        transfer.cancelSent = true;
        const client = this.client;
        if (!client) return;

        const content: P2PFileCancelEventContent = {
            version: P2P_PROTOCOL_VERSION,
            transfer_id: transfer.id,
            from_device_id: transfer.localDeviceId,
            reason,
        };
        try {
            await this.sendSignalEvent(client, transfer.roomId, P2P_EVENT_CANCEL, content);
        } catch (e) {
            logger.warn("Failed to send P2P cancel event", e);
        }
    }

    private async sendSignalEvent(
        client: MatrixClient,
        roomId: string,
        eventType: string,
        content:
            | P2PFileOfferEventContent
            | P2PFileAnswerEventContent
            | P2PFileCandidatesEventContent
            | P2PFileCancelEventContent,
    ): Promise<void> {
        // 通过 sendEvent 发送：matrix-js-sdk 会对已启用加密的房间自动调用 encryptEvent 加密
        await client.sendEvent(
            roomId,
            eventType as keyof TimelineEvents,
            content as unknown as TimelineEvents[keyof TimelineEvents],
        );
    }

    private cleanupResources(transfer: InternalTransfer): void {
        if (transfer.cleaned) return;
        transfer.cleaned = true;
        transfer.disposed = true;

        this.clearOfferTimeout(transfer);
        this.clearConnectionTimeout(transfer);
        this.clearCompletionCleanupTimer(transfer);
        this.clearTransferWatchdog(transfer);
        if (transfer.candidateFlushTimer !== undefined) {
            clearTimeout(transfer.candidateFlushTimer);
            transfer.candidateFlushTimer = undefined;
        }

        for (const cancelWait of Array.from(transfer.bufferWaiters)) {
            try {
                cancelWait();
            } catch {
                // 忽略等待者清理错误
            }
        }
        transfer.bufferWaiters.clear();

        const closeConfirm = transfer.closeConfirm;
        transfer.closeConfirm = undefined;
        if (closeConfirm) {
            try {
                closeConfirm();
            } catch (e) {
                logger.warn("Failed to close P2P confirmation dialog", e);
            }
        }

        const dc = transfer.dc;
        transfer.dc = undefined;
        if (dc) {
            dc.onopen = null;
            dc.onmessage = null;
            dc.onclose = null;
            dc.onerror = null;
            dc.onbufferedamountlow = null;
            if (dc.readyState !== "closed") {
                try {
                    dc.close();
                } catch {
                    // 忽略关闭错误
                }
            }
        }

        const pc = transfer.pc;
        transfer.pc = undefined;
        if (pc) {
            pc.onicecandidate = null;
            pc.ondatachannel = null;
            pc.onconnectionstatechange = null;
            pc.oniceconnectionstatechange = null;
            try {
                pc.close();
            } catch {
                // 忽略关闭错误
            }
        }

        transfer.pendingRemoteCandidates = [];
        transfer.localCandidateQueue = [];
        transfer.receivedChunks = [];
        transfer.file = undefined;
        transfer.remoteDescriptionSet = false;
    }

    private createTransfer(params: {
        id: string;
        direction: P2PTransferDirection;
        roomId: string;
        peerUserId: string;
        localDeviceId: string;
        fileName: string;
        fileSize: number;
        mime: string;
        sha256?: string;
        status: P2PTransferStatus;
    }): InternalTransfer {
        const state: P2PTransferState = {
            transferId: params.id,
            roomId: params.roomId,
            peerUserId: params.peerUserId,
            direction: params.direction,
            fileName: params.fileName,
            fileSize: params.fileSize,
            mime: params.mime,
            status: params.status,
            bytesTransferred: 0,
            sha256: params.sha256,
        };

        return {
            id: params.id,
            direction: params.direction,
            roomId: params.roomId,
            peerUserId: params.peerUserId,
            localDeviceId: params.localDeviceId,
            state,
            expectedSize: params.fileSize,
            receivedChunks: [],
            receiveChain: Promise.resolve(),
            lastProgressAt: Date.now(),
            dcOpen: false,
            answered: false,
            signalingReady: false,
            remoteDescriptionSet: false,
            drainingRemoteCandidates: false,
            pendingRemoteCandidates: [],
            localCandidateQueue: [],
            bufferWaiters: new Set(),
            cancelSent: false,
            disposed: false,
            cleaned: false,
        };
    }

    private getLocalDeviceId(client: MatrixClient): string {
        return client.getDeviceId() || "unknown-device";
    }

    /** 记录已见过的 transfer_id，并限制集合大小避免长期运行内存增长 */
    private rememberTransferId(transferId: string): void {
        this.knownTransferIds.add(transferId);
        while (this.knownTransferIds.size > 1000) {
            const oldest = this.knownTransferIds.values().next().value;
            if (!oldest) break;
            this.knownTransferIds.delete(oldest);
        }
    }

    /** 清理过旧的终态传输记录，保留最近 100 条及仍有进度弹窗的记录 */
    private pruneTransfers(): void {
        if (this.transfers.size <= 100) return;
        for (const [id, transfer] of Array.from(this.transfers.entries())) {
            if (this.transfers.size <= 100) break;
            if (isActiveStatus(transfer.state.status)) continue;
            if (this.progressDialogs.has(id) || id === this.latestTransferId) continue;
            this.transfers.delete(id);
        }
    }

    private updateTransfer(transfer: InternalTransfer, patch: Partial<P2PTransferState>): void {
        transfer.state = { ...transfer.state, ...patch };
        this.latestTransferId = transfer.id;
        this.emit(transfer.id);
    }

    private openProgressDialog(transferId: string): void {
        void import("./P2PTransferDialog")
            .then((module) => {
                if (!this.transfers.has(transferId)) return;
                try {
                    const handle = Modal.createDialog(module.default, { transferId }, undefined, false, false, {
                        // 点击背景关闭弹窗时同样取消活动传输，避免后台继续传输
                        onBeforeClose: async (reason) => {
                            if (reason === "backgroundClick") {
                                const transfer = this.transfers.get(transferId);
                                if (transfer && isActiveStatus(transfer.state.status)) {
                                    this.cancelTransfer(transferId);
                                }
                            }
                            return true;
                        },
                    });
                    const close = (): void => {
                        try {
                            handle.close();
                        } catch {
                            // 忽略关闭错误
                        }
                    };
                    this.progressDialogs.set(transferId, close);
                    void handle.finished.then(() => {
                        if (this.progressDialogs.get(transferId) === close) {
                            this.progressDialogs.delete(transferId);
                        }
                        this.pruneTransfers();
                    });
                } catch (e) {
                    logger.warn("Failed to open P2P transfer dialog", e);
                }
            })
            .catch((e) => {
                logger.warn("Failed to load P2P transfer dialog", e);
            });
    }

    private closeProgressDialog(transferId: string): void {
        const close = this.progressDialogs.get(transferId);
        this.progressDialogs.delete(transferId);
        if (close) {
            try {
                close();
            } catch {
                // 忽略关闭错误
            }
        }
    }

    private emit(transferId?: string): void {
        for (const listener of Array.from(this.listeners)) {
            try {
                listener(transferId);
            } catch (e) {
                logger.warn("P2P transfer listener threw", e);
            }
        }
    }
}

/** 全局单例 */
export const FileTransferManager = FileTransferManagerClass.instance;
export const fileTransferManager = FileTransferManager;
export default FileTransferManager;
