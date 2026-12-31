/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { act, fireEvent, render, screen, waitFor } from "test-utils-rtl";
import userEvent from "@testing-library/user-event";
import { type MatrixClient } from "matrix-js-sdk/src/matrix";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { stubClient } from "test-utils";
import { copyPlainTextToClipboard } from "@element-hq/element-web-shared-utils";

import { _t } from "../../../languageHandler";
import { MatrixClientPeg } from "../../../MatrixClientPeg";
import {
    AISummarizeError,
    MAX_SUMMARY_SEGMENT_CHARS,
    MAX_SUMMARY_SEGMENTS,
    MAX_SUMMARY_TOTAL_CHARS,
    formatSummaryAsText,
    summarizeSegments,
    type SummarizeResponse,
} from "../../../ai/summarize";
import AIMeetingNotesDialog, { type AIMeetingNotesDialogProps } from "./AIMeetingNotesDialog";

vi.mock("../../../ai/summarize", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../ai/summarize")>();
    return {
        ...actual,
        summarizeSegments: vi.fn(),
    };
});

vi.mock("@element-hq/element-web-shared-utils", async () => ({
    ...(await vi.importActual("@element-hq/element-web-shared-utils")),
    copyPlainTextToClipboard: vi.fn(),
}));

const SUMMARY: SummarizeResponse = {
    headline: "Meeting headline",
    overview: "Overview <b>not html</b>",
    keyPoints: ["Point one"],
    decisions: ["Decision one", "Decision two"],
    provider: "Test provider",
    model: "Test model",
    truncated: false,
};

describe("AIMeetingNotesDialog", () => {
    let mockClient: MatrixClient;

    beforeEach(() => {
        vi.clearAllMocks();
        stubClient();
        mockClient = vi.mocked(MatrixClientPeg.safeGet());
        vi.mocked(copyPlainTextToClipboard).mockResolvedValue(true);
        vi.mocked(summarizeSegments).mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function renderDialog(props: Partial<AIMeetingNotesDialogProps> = {}): {
        onFinished: ReturnType<typeof vi.fn>;
        unmount: () => void;
    } {
        const onFinished = vi.fn();
        const { unmount } = render(<AIMeetingNotesDialog onFinished={onFinished} {...props} />);
        return { onFinished, unmount };
    }

    function mockAbortablePendingRequest(): () => AbortSignal | undefined {
        let capturedSignal: AbortSignal | undefined;
        vi.mocked(summarizeSegments).mockImplementation((_segments, options) => {
            capturedSignal = options?.signal;
            return new Promise((_resolve, reject) => {
                options?.signal?.addEventListener("abort", () => {
                    reject(new DOMException("Operation aborted", "AbortError"));
                });
            });
        });
        return () => capturedSignal;
    }

    function setTranscript(text: string): void {
        fireEvent.change(screen.getByTestId("ai-meeting-summary-transcript"), { target: { value: text } });
    }

    it("discloses pasted transcript text and metadata without absolute retention promises", () => {
        renderDialog();
        const notice = screen.getByTestId("ai-meeting-summary-privacy-notice").textContent ?? "";
        expect(notice).toContain(_t("neboer|summarize|meeting_privacy_notice"));
        expect(notice).toMatch(/transcript/i);
        expect(notice).toMatch(/metadata/i);
        expect(notice).toMatch(/no tasks/i);
        expect(notice).not.toMatch(/does not store/i);
        expect(notice).not.toContain("不会保存");
    });

    it("does not send anything before the user pastes text and clicks Generate summary", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        renderDialog();

        expect(screen.getByTestId("ai-meeting-summary-empty")).toHaveTextContent(_t("neboer|summarize|empty_meeting"));
        expect(screen.getByTestId("dialog-primary-button")).toHaveTextContent(_t("action|close"));
        expect(summarizeSegments).not.toHaveBeenCalled();

        setTranscript("Line one\n\nLine two");
        expect(screen.getByTestId("ai-meeting-summary-count")).toHaveTextContent("18 characters in 2 segments");
        expect(screen.getByTestId("ai-meeting-summary-ready")).toBeInTheDocument();
        expect(screen.getByTestId("dialog-primary-button")).toHaveTextContent(_t("neboer|summarize|generate"));
        expect(summarizeSegments).not.toHaveBeenCalled();

        await userEvent.type(screen.getByTestId("ai-meeting-summary-title"), "Board sync");
        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(summarizeSegments).toHaveBeenCalledTimes(1);
        const [segments, options] = vi.mocked(summarizeSegments).mock.calls[0];
        expect(segments.map((segment) => segment.body)).toEqual(["Line one", "Line two"]);
        expect(options).toMatchObject({ mode: "meeting", title: "Board sync" });
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        expect(await screen.findByTestId("ai-meeting-summary-result")).toBeInTheDocument();
    });

    it("renders decisions, plain-text overview, metadata, disclaimer and never writes to the room", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        const { onFinished } = renderDialog();
        setTranscript("Line one");

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(await screen.findByTestId("ai-meeting-summary-headline")).toHaveTextContent("Meeting headline");
        const overview = screen.getByTestId("ai-meeting-summary-overview");
        expect(overview).toHaveTextContent("Overview <b>not html</b>");
        expect(overview.querySelector("b")).toBeNull();
        const decisions = screen.getByTestId("ai-meeting-summary-decisions");
        expect(decisions).toHaveTextContent("Decision one");
        expect(decisions).toHaveTextContent("Decision two");
        expect(screen.getByTestId("ai-meeting-summary-key-points")).toHaveTextContent("Point one");
        expect(screen.getByTestId("ai-meeting-summary-provider")).toHaveTextContent("Test provider");
        expect(screen.getByTestId("ai-meeting-summary-model")).toHaveTextContent("Test model");
        expect(screen.getByTestId("ai-meeting-summary-disclaimer")).toHaveTextContent(
            _t("neboer|summarize|ai_disclaimer"),
        );
        expect(mockClient.sendEvent).not.toHaveBeenCalled();
        expect(mockClient.sendMessage).not.toHaveBeenCalled();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(onFinished).toHaveBeenCalledTimes(1);
    });

    it("warns before sending when pasted text exceeds the budget and sends only bounded plaintext", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue({ ...SUMMARY, decisions: [] });
        renderDialog();
        const longText = Array.from({ length: 3 }, (_, i) => `${i}:${"z".repeat(6000)}`).join("\n");
        setTranscript(longText);

        expect(screen.getByTestId("ai-meeting-summary-over-limit")).toHaveTextContent(
            _t("neboer|summarize|meeting_truncated_hint"),
        );
        expect(summarizeSegments).not.toHaveBeenCalled();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        const [segments, options] = vi.mocked(summarizeSegments).mock.calls[0];
        expect(options?.mode).toBe("meeting");
        expect(segments.length).toBeLessThanOrEqual(MAX_SUMMARY_SEGMENTS);
        expect(segments.reduce((total, segment) => total + segment.body.length, 0)).toBeLessThanOrEqual(
            MAX_SUMMARY_TOTAL_CHARS,
        );
        for (const segment of segments) {
            expect(segment.body.length).toBeLessThanOrEqual(MAX_SUMMARY_SEGMENT_CHARS);
        }

        expect(await screen.findByTestId("ai-meeting-summary-client-truncated")).toHaveTextContent(
            _t("neboer|summarize|meeting_truncated_hint"),
        );
    });

    it("shows a server truncation notice when the service reports truncation", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue({ ...SUMMARY, truncated: true });
        renderDialog();
        setTranscript("Line one");

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(await screen.findByTestId("ai-meeting-summary-truncated")).toHaveTextContent(
            _t("neboer|summarize|truncated_notice_general"),
        );
    });

    it("ignores rapid double clicks while a request is already in flight", async () => {
        const getSignal = mockAbortablePendingRequest();
        renderDialog();
        setTranscript("Line one");
        const generate = screen.getByTestId("dialog-primary-button");

        act(() => {
            generate.click();
            generate.click();
        });

        expect(summarizeSegments).toHaveBeenCalledTimes(1);
        expect(getSignal()?.aborted).toBe(false);
    });

    it("cancels an in-flight request and can retry", async () => {
        const getSignal = mockAbortablePendingRequest();
        renderDialog();
        setTranscript("Line one");

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(screen.getByTestId("ai-meeting-summary-loading")).toBeInTheDocument();
        await userEvent.click(screen.getByTestId("dialog-cancel-button"));

        expect(getSignal()?.aborted).toBe(true);
        expect(screen.getByTestId("ai-meeting-summary-cancelled")).toBeInTheDocument();

        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        await userEvent.click(screen.getByTestId("ai-meeting-summary-retry"));
        expect(await screen.findByTestId("ai-meeting-summary-result")).toBeInTheDocument();
        expect(summarizeSegments).toHaveBeenCalledTimes(2);
    });

    it("aborts an in-flight request when unmounted", async () => {
        const getSignal = mockAbortablePendingRequest();
        const { unmount } = renderDialog();
        setTranscript("Line one");

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(getSignal()?.aborted).toBe(false);
        unmount();
        expect(getSignal()?.aborted).toBe(true);
    });

    it("reports a localized timeout error", async () => {
        mockAbortablePendingRequest();
        renderDialog({ timeoutMs: 20 });
        setTranscript("Line one");

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(await screen.findByTestId("ai-meeting-summary-error")).toHaveTextContent(
            _t("neboer|summarize|error_timeout"),
        );
    });

    it("maps errors to localized text without leaking details", async () => {
        vi.mocked(summarizeSegments).mockRejectedValue(new AISummarizeError("upstream", "failed", "RAW_OUTPUT"));
        renderDialog();
        setTranscript("Line one");

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        const error = await screen.findByTestId("ai-meeting-summary-error");
        expect(error).toHaveTextContent(_t("neboer|summarize|error_service_unavailable"));
        expect(error).not.toHaveTextContent("RAW_OUTPUT");
    });

    it("copies the full notes including decisions and reports copy failure", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        renderDialog();
        setTranscript("Line one");

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        await screen.findByTestId("ai-meeting-summary-result");

        await userEvent.click(screen.getByTestId("ai-meeting-summary-copy-summary"));
        expect(copyPlainTextToClipboard).toHaveBeenCalledWith(formatSummaryAsText(SUMMARY));
        await waitFor(() =>
            expect(screen.getByTestId("ai-meeting-summary-copy-summary")).toHaveTextContent(
                _t("neboer|summarize|copied"),
            ),
        );

        await userEvent.click(screen.getByTestId("ai-meeting-summary-copy-decision-0"));
        expect(copyPlainTextToClipboard).toHaveBeenCalledWith("Decision one");

        vi.mocked(copyPlainTextToClipboard).mockRejectedValueOnce(new Error("denied"));
        await userEvent.click(screen.getByTestId("ai-meeting-summary-copy-point-0"));
        expect(await screen.findByTestId("ai-meeting-summary-copy-failed")).toHaveTextContent(
            _t("neboer|summarize|copy_failed"),
        );
    });
});
