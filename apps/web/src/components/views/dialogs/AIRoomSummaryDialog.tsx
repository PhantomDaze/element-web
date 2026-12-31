/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useCallback, useEffect, useState } from "react";
import { type Room } from "matrix-js-sdk/src/matrix";

import { _t } from "../../../languageHandler";
import {
    collectRoomSummaryInput,
    summarizeSegments,
    SUMMARY_MODE_ROOM,
    type ThreadSummaryCollection,
} from "../../../ai/summarize";
import BaseDialog from "./BaseDialog";
import DialogButtons from "../elements/DialogButtons";
import {
    DEFAULT_SUMMARY_TIMEOUT_MS,
    getSummaryStatusContent,
    SummaryAdditiveButtons,
    SummaryPrivacyNotice,
    SummaryResultView,
    useSummaryCopy,
    useSummaryRequest,
} from "./AISummaryDialogShared";

export interface AIRoomSummaryDialogProps {
    room: Room;
    onFinished(this: void): void;
    /** 可在嵌入或测试时覆盖请求超时时间。 */
    timeoutMs?: number;
}

/**
 * AI 房间摘要对话框：只收集当前房间已加载的主时间线明文消息，点击生成后才发送，不写回房间。
 */
export default function AIRoomSummaryDialog({
    room,
    onFinished,
    timeoutMs = DEFAULT_SUMMARY_TIMEOUT_MS,
}: AIRoomSummaryDialogProps): JSX.Element {
    const collect = useCallback(() => collectRoomSummaryInput(room), [room]);
    const [collection, setCollection] = useState<ThreadSummaryCollection>(() => collect());
    const [title, setTitle] = useState("");
    const request = useSummaryRequest(SUMMARY_MODE_ROOM, timeoutMs);
    const copy = useSummaryCopy();

    const { reset: resetRequest, run: runRequest, cancel: cancelRequest } = request;
    const { reset: resetCopy, copy: copyText } = copy;

    // 房间变化时重新收集已加载消息并重置对话框状态
    useEffect(() => {
        resetRequest();
        resetCopy();
        setCollection(collect());
        setTitle("");
    }, [collect, resetRequest, resetCopy]);

    const handleGenerate = useCallback((): void => {
        const latest = collect();
        setCollection(latest);
        if (latest.segments.length === 0) return;

        resetCopy();
        void runRequest((signal) => summarizeSegments(latest.segments, { mode: SUMMARY_MODE_ROOM, signal, title }));
    }, [collect, resetCopy, runRequest, title]);

    const handleCopy = useCallback(
        (text: string, target: Parameters<typeof copyText>[1]): void => {
            void copyText(text, target);
        },
        [copyText],
    );

    const hasSegments = collection.segments.length > 0;
    const state = request.state;

    let content: JSX.Element;
    const statusContent = getSummaryStatusContent(state, "ai-room-summary");
    if (statusContent) {
        content = statusContent;
    } else if (state.status === "success" && state.response) {
        content = (
            <SummaryResultView
                response={state.response}
                clientTruncated={collection.truncated}
                copyState={copy.copyState}
                isCopied={copy.isCopied}
                onCopy={handleCopy}
                testIdPrefix="ai-room-summary"
                resultLabel={_t("neboer|summarize|room_result_label")}
                truncatedNotice={_t("neboer|summarize|truncated_notice_general")}
                clientTruncatedNotice={_t("neboer|summarize|client_truncated_hint")}
            />
        );
    } else if (!hasSegments) {
        content = (
            <div role="alert" data-testid="ai-room-summary-empty" className="mx_AIThreadSummaryDialog_empty">
                {_t("neboer|summarize|empty_room")}
            </div>
        );
    } else {
        content = (
            <div data-testid="ai-room-summary-ready" className="mx_AIThreadSummaryDialog_ready">
                <p className="mx_AIThreadSummaryDialog_notice">{_t("neboer|summarize|room_ready_hint")}</p>
                <label className="mx_AIThreadSummaryDialog_field">
                    <span>{_t("neboer|summarize|title_optional_label")}</span>
                    <input
                        type="text"
                        className="mx_AIThreadSummaryDialog_input"
                        data-testid="ai-room-summary-title"
                        value={title}
                        onChange={(event) => setTitle(event.target.value)}
                    />
                </label>
                {collection.truncated && (
                    <p
                        role="status"
                        data-testid="ai-room-summary-client-truncated"
                        className="mx_AIThreadSummaryDialog_notice"
                    >
                        {_t("neboer|summarize|client_truncated_hint")}
                    </p>
                )}
            </div>
        );
    }

    let primaryButton: string;
    let onPrimaryButtonClick: (() => void) | undefined;
    let primaryDisabled: boolean | undefined;

    if (state.status === "loading") {
        primaryButton = _t("neboer|summarize|loading");
        primaryDisabled = true;
    } else if (state.status === "idle" && hasSegments) {
        primaryButton = _t("neboer|summarize|generate");
        onPrimaryButtonClick = handleGenerate;
    } else {
        primaryButton = _t("action|close");
        onPrimaryButtonClick = onFinished;
    }

    return (
        <BaseDialog
            className="mx_AIThreadSummaryDialog mx_AIRoomSummaryDialog"
            title={_t("neboer|summarize|room_title")}
            onFinished={onFinished}
            contentId="mx_AIRoomSummaryDialog_content"
            fixedWidth={true}
        >
            <div id="mx_AIRoomSummaryDialog_content" className="mx_Dialog_content mx_AIThreadSummaryDialog_content">
                <SummaryPrivacyNotice testId="ai-room-summary-privacy-notice">
                    {_t("neboer|summarize|room_privacy_notice")}
                </SummaryPrivacyNotice>
                {content}
            </div>
            <DialogButtons
                primaryButton={primaryButton}
                onPrimaryButtonClick={onPrimaryButtonClick}
                hasCancel={state.status === "loading"}
                cancelButton={_t("action|cancel")}
                onCancel={cancelRequest}
                primaryDisabled={primaryDisabled}
                additive={
                    <SummaryAdditiveButtons
                        state={state}
                        hasInput={hasSegments}
                        isCopied={copy.isCopied}
                        copyState={copy.copyState}
                        onCopy={handleCopy}
                        onRetry={handleGenerate}
                        testIdPrefix="ai-room-summary"
                    />
                }
                focus={state.status !== "loading"}
            />
        </BaseDialog>
    );
}
