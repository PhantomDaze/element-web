/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useCallback, useMemo, useState } from "react";

import { _t } from "../../../languageHandler";
import {
    MAX_SUMMARY_SEGMENTS,
    MAX_SUMMARY_TOTAL_CHARS,
    splitMeetingTranscript,
    summarizeSegments,
    SUMMARY_MODE_MEETING,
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

export interface AIMeetingNotesDialogProps {
    onFinished(this: void): void;
    /** 可在嵌入或测试时覆盖请求超时时间。 */
    timeoutMs?: number;
}

/**
 * AI 会议纪要对话框：用户粘贴会议转写文本后手动生成，发送前明确提示隐私与大小限制，
 * 结果仅在此展示，不创建任务，也不写回任何房间。
 */
export default function AIMeetingNotesDialog({
    onFinished,
    timeoutMs = DEFAULT_SUMMARY_TIMEOUT_MS,
}: AIMeetingNotesDialogProps): JSX.Element {
    const [text, setText] = useState("");
    const [title, setTitle] = useState("");
    const collection = useMemo(() => splitMeetingTranscript(text), [text]);
    const request = useSummaryRequest(SUMMARY_MODE_MEETING, timeoutMs);
    const copy = useSummaryCopy();

    const { reset: resetRequest, run: runRequest, cancel: cancelRequest } = request;
    const { reset: resetCopy, copy: copyText } = copy;

    const handleTextChange = (event: React.ChangeEvent<HTMLTextAreaElement>): void => {
        setText(event.target.value);
        if (request.state.status !== "idle") resetRequest();
        if (copy.copyState.status !== "idle") resetCopy();
    };

    const handleTitleChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
        setTitle(event.target.value);
        if (request.state.status !== "idle") resetRequest();
        if (copy.copyState.status !== "idle") resetCopy();
    };

    const handleGenerate = useCallback((): void => {
        if (collection.segments.length === 0) return;

        resetCopy();
        void runRequest((signal) =>
            summarizeSegments(collection.segments, { mode: SUMMARY_MODE_MEETING, signal, title }),
        );
    }, [collection, resetCopy, runRequest, title]);

    const handleCopy = useCallback(
        (textToCopy: string, target: Parameters<typeof copyText>[1]): void => {
            void copyText(textToCopy, target);
        },
        [copyText],
    );

    const hasSegments = collection.segments.length > 0;
    const state = request.state;
    const showInput = state.status !== "loading" && state.status !== "success";

    let content: JSX.Element;
    const statusContent = getSummaryStatusContent(state, "ai-meeting-summary");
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
                testIdPrefix="ai-meeting-summary"
                resultLabel={_t("neboer|summarize|meeting_result_label")}
                truncatedNotice={_t("neboer|summarize|truncated_notice_general")}
                clientTruncatedNotice={_t("neboer|summarize|meeting_truncated_hint")}
            />
        );
    } else if (!hasSegments) {
        content = (
            <div role="alert" data-testid="ai-meeting-summary-empty" className="mx_AIThreadSummaryDialog_empty">
                {_t("neboer|summarize|empty_meeting")}
            </div>
        );
    } else {
        content = (
            <div data-testid="ai-meeting-summary-ready" className="mx_AIThreadSummaryDialog_ready">
                <p data-testid="ai-meeting-summary-count" className="mx_AIThreadSummaryDialog_notice">
                    {_t("neboer|summarize|meeting_transcript_count", {
                        chars: text.length,
                        segments: collection.segments.length,
                    })}
                </p>
                <p className="mx_AIThreadSummaryDialog_notice">
                    {_t("neboer|summarize|meeting_transcript_hint", {
                        chars: MAX_SUMMARY_TOTAL_CHARS,
                        segments: MAX_SUMMARY_SEGMENTS,
                    })}
                </p>
                {collection.truncated && (
                    <p
                        role="alert"
                        data-testid="ai-meeting-summary-over-limit"
                        className="mx_AIThreadSummaryDialog_error"
                    >
                        {_t("neboer|summarize|meeting_truncated_hint")}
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
            className="mx_AIThreadSummaryDialog mx_AIMeetingNotesDialog"
            title={_t("neboer|summarize|meeting_title")}
            onFinished={onFinished}
            contentId="mx_AIMeetingNotesDialog_content"
            fixedWidth={true}
        >
            <div id="mx_AIMeetingNotesDialog_content" className="mx_Dialog_content mx_AIThreadSummaryDialog_content">
                <SummaryPrivacyNotice testId="ai-meeting-summary-privacy-notice">
                    {_t("neboer|summarize|meeting_privacy_notice")}
                </SummaryPrivacyNotice>
                {showInput && (
                    <div className="mx_AIThreadSummaryDialog_ready">
                        <label className="mx_AIThreadSummaryDialog_field" htmlFor="mx_AIMeetingNotesDialog_transcript">
                            <span>{_t("neboer|summarize|meeting_transcript_label")}</span>
                            <textarea
                                id="mx_AIMeetingNotesDialog_transcript"
                                className="mx_AIThreadSummaryDialog_textarea"
                                data-testid="ai-meeting-summary-transcript"
                                value={text}
                                onChange={handleTextChange}
                                placeholder={_t("neboer|summarize|meeting_transcript_placeholder")}
                                rows={8}
                            />
                        </label>
                        <label className="mx_AIThreadSummaryDialog_field" htmlFor="mx_AIMeetingNotesDialog_title">
                            <span>{_t("neboer|summarize|title_optional_label")}</span>
                            <input
                                id="mx_AIMeetingNotesDialog_title"
                                type="text"
                                className="mx_AIThreadSummaryDialog_input"
                                data-testid="ai-meeting-summary-title"
                                value={title}
                                onChange={handleTitleChange}
                            />
                        </label>
                    </div>
                )}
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
                        testIdPrefix="ai-meeting-summary"
                    />
                }
                focus={state.status !== "loading"}
            />
        </BaseDialog>
    );
}
