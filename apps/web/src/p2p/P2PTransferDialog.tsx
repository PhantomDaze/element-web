/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useCallback, useEffect, useState } from "react";

import BaseDialog from "../components/views/dialogs/BaseDialog";
import { _t } from "../languageHandler";
import { formatBytes } from "../utils/FormattingUtils";
import { fileTransferManager, type P2PTransferState, type P2PTransferStatus } from "./FileTransferManager";

export interface P2PTransferDialogProps {
    /** 要展示的传输 ID；未提供时展示最近一次传输 */
    transferId?: string;
    onFinished?: () => void;
}

const ACTIVE_STATUSES: ReadonlySet<P2PTransferStatus> = new Set([
    "waiting_accept",
    "waiting_answer",
    "connecting",
    "transferring",
    "verifying",
]);

// 使用字面量 _t 调用：matrix-gen-i18n 只会提取字面量 key，动态拼接会被误删
function errorText(error?: string): string {
    switch (error) {
        case "connection_timeout":
            return _t("neboer|p2p|error_connection_timeout");
        case "connection_failed":
            return _t("neboer|p2p|error_connection_failed");
        case "connection_closed":
            return _t("neboer|p2p|error_connection_closed");
        case "checksum_mismatch":
            return _t("neboer|p2p|error_checksum_mismatch");
        case "size_mismatch":
            return _t("neboer|p2p|error_size_mismatch");
        case "invalid_channel":
            return _t("neboer|p2p|error_invalid_channel");
        case "invalid_answer":
            return _t("neboer|p2p|error_invalid_answer");
        case "invalid_data":
            return _t("neboer|p2p|error_invalid_data");
        case "offer_timeout":
        case "timeout":
            return _t("neboer|p2p|error_offer_timeout");
        case "offer_send_failed":
            return _t("neboer|p2p|error_offer_send_failed");
        case "receive_failed":
            return _t("neboer|p2p|error_receive_failed");
        case "send_failed":
            return _t("neboer|p2p|error_send_failed");
        case "stopped":
            return _t("neboer|p2p|error_stopped");
        default:
            return _t("neboer|p2p|error_unknown");
    }
}

function resolveTransfer(transferId?: string): P2PTransferState | null {
    if (transferId) return fileTransferManager.getTransfer(transferId);
    return fileTransferManager.getLatestTransfer();
}

function isActive(status: P2PTransferStatus): boolean {
    return ACTIVE_STATUSES.has(status);
}

function statusText(transfer: P2PTransferState): string {
    switch (transfer.status) {
        case "waiting_accept":
            return _t("neboer|p2p|status_waiting_accept");
        case "waiting_answer":
            return _t("neboer|p2p|status_waiting_answer");
        case "connecting":
            return _t("neboer|p2p|status_connecting");
        case "transferring":
            return transfer.direction === "send" ? _t("neboer|p2p|status_sending") : _t("neboer|p2p|status_receiving");
        case "verifying":
            return _t("neboer|p2p|status_verifying");
        case "completed":
            return _t("neboer|p2p|status_completed");
        case "cancelled":
            return _t("neboer|p2p|status_cancelled");
        case "rejected":
            return _t("neboer|p2p|status_rejected");
        case "failed":
            return _t("neboer|p2p|status_failed_with_reason", {
                reason: errorText(transfer.error),
            });
    }
}

const P2PTransferDialog: React.FC<P2PTransferDialogProps> = ({ transferId, onFinished }): JSX.Element | null => {
    const [transfer, setTransfer] = useState<P2PTransferState | null>(() => resolveTransfer(transferId));

    useEffect(() => {
        const update = (): void => {
            setTransfer(resolveTransfer(transferId));
        };
        update();
        return fileTransferManager.subscribe(update);
    }, [transferId]);

    const handleFinished = useCallback((): void => {
        const current = resolveTransfer(transferId);
        if (current && isActive(current.status)) {
            fileTransferManager.cancelTransfer(current.transferId);
        }
        onFinished?.();
    }, [transferId, onFinished]);

    if (!transfer) return null;

    const size = Math.max(0, transfer.fileSize);
    const transferred = Math.max(0, Math.min(transfer.bytesTransferred, size));
    const percent =
        transfer.status === "completed"
            ? 100
            : size === 0
              ? 0
              : Math.min(100, Math.max(0, Math.floor((transferred / size) * 100)));
    const active = isActive(transfer.status);

    return (
        <BaseDialog
            className="mx_P2PTransferDialog"
            title={_t("neboer|p2p|dialog_title")}
            onFinished={handleFinished}
            contentId="mx_Dialog_content"
        >
            <div className="mx_Dialog_content" id="mx_Dialog_content">
                <div>{_t("neboer|p2p|file_label", { name: transfer.fileName })}</div>
                <div>{_t("neboer|p2p|peer_label", { peer: transfer.peerUserId })}</div>
                <div style={{ margin: "12px 0" }}>
                    <progress
                        className="mx_ProgressBar"
                        max={Math.max(size, 1)}
                        value={transfer.status === "completed" ? Math.max(size, 1) : transferred}
                    />
                </div>
                <div>
                    {percent}% · {formatBytes(transferred)} / {formatBytes(size)}
                </div>
                <div role="status" style={{ marginTop: 8 }}>
                    {statusText(transfer)}
                </div>
                {transfer.status === "failed" && (
                    <div
                        className="mx_P2PTransferDialog_hint"
                        style={{ marginTop: 8, color: "var(--cpd-color-text-secondary)" }}
                    >
                        {_t("neboer|p2p|fallback_hint")}
                    </div>
                )}
                <div style={{ marginTop: 16, display: "flex", gap: 8, justifyContent: "flex-end" }}>
                    {active ? (
                        <button
                            type="button"
                            className="mx_LegacyDialogButton"
                            onClick={() => fileTransferManager.cancelTransfer(transfer.transferId)}
                        >
                            {_t("action|cancel")}
                        </button>
                    ) : (
                        <button type="button" className="mx_LegacyDialogButton" onClick={handleFinished}>
                            {_t("action|close")}
                        </button>
                    )}
                </div>
            </div>
        </BaseDialog>
    );
};

export default P2PTransferDialog;
export { P2PTransferDialog };
