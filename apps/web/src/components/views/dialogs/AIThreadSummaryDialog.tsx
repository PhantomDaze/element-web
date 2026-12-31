/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useCallback, useEffect, useState } from "react";
import { type MatrixEvent, type Room } from "matrix-js-sdk/src/matrix";
import { IconButton } from "@vector-im/compound-web";
import AiIcon from "@vector-im/compound-design-tokens/assets/web/icons/ai";

import { _t } from "../../../languageHandler";
import Modal from "../../../Modal";
import {
    collectThreadSummaryInput,
    summarizeSegments,
    SUMMARY_MODE_THREAD,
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

export { DEFAULT_SUMMARY_TIMEOUT_MS };

export interface AIThreadSummaryDialogProps {
    room: Room;
    mxEvent: MatrixEvent;
    onFinished(this: void): void;
    /** 可在嵌入或测试时覆盖请求超时时间。 */
    timeoutMs?: number;
}

export interface AIThreadSummaryButtonProps {
    room: Room;
    mxEvent: MatrixEvent;
}

/**
 * 线程面板头部的「总结线程」入口按钮，点击打开摘要对话框。
 * 不立即发送任何内容，真正请求由对话框中的「生成摘要」按钮触发。
 */
export function AIThreadSummaryButton({ room, mxEvent }: AIThreadSummaryButtonProps): JSX.Element {
    const label = _t("neboer|summarize|action");

    const onClick = (event: React.MouseEvent<HTMLButtonElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        Modal.createDialog(AIThreadSummaryDialog, { room, mxEvent });
    };

    return (
        <IconButton
            kind="secondary"
            size="28px"
            tooltip={label}
            aria-label={label}
            data-testid="ai-thread-summary-button"
            onClick={onClick}
        >
            <AiIcon />
        </IconButton>
    );
}

/**
 * AI 线程摘要对话框：展示隐私提示，用户点击生成后才提交已解密明文，仅展示结果，不写回房间。
 */
export default function AIThreadSummaryDialog({
    room,
    mxEvent,
    onFinished,
    timeoutMs = DEFAULT_SUMMARY_TIMEOUT_MS,
}: AIThreadSummaryDialogProps): JSX.Element {
    const collect = useCallback(() => collectThreadSummaryInput(room, mxEvent), [room, mxEvent]);
    const [collection, setCollection] = useState<ThreadSummaryCollection>(() => collect());
    const request = useSummaryRequest(SUMMARY_MODE_THREAD, timeoutMs);
    const copy = useSummaryCopy();

    const { reset: resetRequest, run: runRequest, cancel: cancelRequest } = request;
    const { reset: resetCopy, copy: copyText } = copy;

    // 房间或线程根变化时重新收集输入并重置对话框状态
    useEffect(() => {
        resetRequest();
        resetCopy();
        setCollection(collect());
    }, [collect, resetRequest, resetCopy]);

    const handleGenerate = useCallback((): void => {
        const latest = collect();
        setCollection(latest);
        if (latest.segments.length === 0) return;

        resetCopy();
        void runRequest((signal) => summarizeSegments(latest.segments, { signal }));
    }, [collect, resetCopy, runRequest]);

    const handleCopy = useCallback(
        (text: string, target: Parameters<typeof copyText>[1]): void => {
            void copyText(text, target);
        },
        [copyText],
    );

    const hasSegments = collection.segments.length > 0;
    const state = request.state;

    let content: JSX.Element;
    const statusContent = getSummaryStatusContent(state, "ai-thread-summary");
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
                testIdPrefix="ai-thread-summary"
                resultLabel={_t("neboer|summarize|result_label")}
                truncatedNotice={_t("neboer|summarize|truncated_notice")}
                clientTruncatedNotice={_t("neboer|summarize|client_truncated_hint")}
            />
        );
    } else if (!hasSegments) {
        content = (
            <div role="alert" data-testid="ai-thread-summary-empty" className="mx_AIThreadSummaryDialog_empty">
                {_t("neboer|summarize|empty_thread")}
            </div>
        );
    } else {
        content = (
            <div data-testid="ai-thread-summary-ready" className="mx_AIThreadSummaryDialog_ready">
                <p className="mx_AIThreadSummaryDialog_notice">{_t("neboer|summarize|ready_hint")}</p>
                {collection.truncated && (
                    <p
                        role="status"
                        data-testid="ai-thread-summary-client-truncated"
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
            className="mx_AIThreadSummaryDialog"
            title={_t("neboer|summarize|title")}
            onFinished={onFinished}
            contentId="mx_AIThreadSummaryDialog_content"
            fixedWidth={true}
        >
            <div id="mx_AIThreadSummaryDialog_content" className="mx_Dialog_content mx_AIThreadSummaryDialog_content">
                <SummaryPrivacyNotice testId="ai-thread-summary-privacy-notice">
                    {_t("neboer|summarize|privacy_notice")}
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
                        testIdPrefix="ai-thread-summary"
                    />
                }
                focus={state.status !== "loading"}
            />
        </BaseDialog>
    );
}
