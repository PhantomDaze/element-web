/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { act, render, screen, waitFor } from "test-utils-rtl";
import userEvent from "@testing-library/user-event";
import { type MatrixClient, type MatrixEvent, PendingEventOrdering, Room } from "matrix-js-sdk/src/matrix";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkMessage, stubClient } from "test-utils";
import { populateThread } from "test-utils/threads";
import { copyPlainTextToClipboard } from "@element-hq/element-web-shared-utils";

import { _t } from "../../../languageHandler";
import Modal from "../../../Modal";
import { MatrixClientPeg } from "../../../MatrixClientPeg";
import {
    AISummarizeError,
    formatSummaryAsText,
    summarizeSegments,
    type SummarizeResponse,
} from "../../../ai/summarize";
import AIThreadSummaryDialog, { AIThreadSummaryButton, type AIThreadSummaryDialogProps } from "./AIThreadSummaryDialog";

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
    headline: "Thread headline",
    overview: "Overview <b>not html</b>",
    keyPoints: ["Point one", "Point two"],
    provider: "Test provider",
    model: "Test model",
    truncated: false,
};

describe("AIThreadSummaryDialog", () => {
    let mockClient: MatrixClient;
    let room: Room;
    let rootEvent: MatrixEvent;

    beforeEach(async () => {
        vi.clearAllMocks();
        stubClient();
        mockClient = vi.mocked(MatrixClientPeg.safeGet());
        vi.mocked(copyPlainTextToClipboard).mockResolvedValue(true);
        vi.mocked(summarizeSegments).mockReset();
        vi.spyOn(mockClient, "supportsThreads").mockReturnValue(true);

        room = new Room("!room:example.org", mockClient, mockClient.getUserId() ?? "", {
            pendingEventOrdering: PendingEventOrdering.Detached,
        });
        const thread = await populateThread({
            room,
            client: mockClient,
            authorId: mockClient.getUserId()!,
            participantUserIds: [mockClient.getUserId()!],
            length: 3,
            ts: 1000,
        });
        rootEvent = thread.rootEvent;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function renderDialog(
        event: MatrixEvent = rootEvent,
        props: Partial<AIThreadSummaryDialogProps> = {},
    ): { onFinished: ReturnType<typeof vi.fn>; unmount: () => void } {
        const onFinished = vi.fn();
        const { unmount } = render(
            <AIThreadSummaryDialog room={room} mxEvent={event} onFinished={onFinished} {...props} />,
        );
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

    it("discloses thread content and metadata in the privacy notice without promising deletion", () => {
        renderDialog();

        const notice = screen.getByTestId("ai-thread-summary-privacy-notice").textContent ?? "";
        expect(notice).toContain(_t("neboer|summarize|privacy_notice"));
        expect(notice).toMatch(/sender/i);
        expect(notice).toMatch(/timestamp/i);
        expect(notice).not.toMatch(/does not store/i);
        expect(notice).not.toContain("不会保存");
    });

    it("ignores rapid double clicks while a request is already in flight", async () => {
        const getSignal = mockAbortablePendingRequest();
        renderDialog();
        const generate = screen.getByTestId("dialog-primary-button");

        // 在同一批次中连续触发两次点击，模拟快速双击时按钮尚未重渲染为禁用的场景
        act(() => {
            generate.click();
            generate.click();
        });

        expect(summarizeSegments).toHaveBeenCalledTimes(1);
        expect(getSignal()?.aborted).toBe(false);
    });

    it("keeps the new request timeout when a cancelled request settles late", async () => {
        const first = Promise.withResolvers<SummarizeResponse>();
        let secondSignal: AbortSignal | undefined;
        vi.mocked(summarizeSegments)
            .mockImplementationOnce(() => first.promise)
            .mockImplementationOnce((_segments, options) => {
                secondSignal = options?.signal;
                return new Promise((_resolve, reject) => {
                    options?.signal?.addEventListener("abort", () => {
                        reject(new DOMException("Operation aborted", "AbortError"));
                    });
                });
            });
        renderDialog(rootEvent, { timeoutMs: 50 });

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        await userEvent.click(screen.getByTestId("dialog-cancel-button"));
        expect(screen.getByTestId("ai-thread-summary-cancelled")).toBeInTheDocument();

        await userEvent.click(screen.getByTestId("ai-thread-summary-retry"));
        expect(screen.getByTestId("ai-thread-summary-loading")).toBeInTheDocument();

        // 旧请求在重试开始后才收尾；它不应清掉新请求的超时定时器
        first.reject(new DOMException("Operation aborted", "AbortError"));
        await waitFor(() => expect(secondSignal).toBeDefined());

        const error = await screen.findByTestId("ai-thread-summary-error");
        expect(error).toHaveTextContent(_t("neboer|summarize|error_timeout"));
        expect(secondSignal?.aborted).toBe(true);
    });

    it("can retry successfully after cancelling a request", async () => {
        mockAbortablePendingRequest();
        renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        await userEvent.click(screen.getByTestId("dialog-cancel-button"));
        expect(screen.getByTestId("ai-thread-summary-cancelled")).toBeInTheDocument();

        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        await userEvent.click(screen.getByTestId("ai-thread-summary-retry"));

        expect(await screen.findByTestId("ai-thread-summary-result")).toBeInTheDocument();
        expect(summarizeSegments).toHaveBeenCalledTimes(2);
    });

    it("shows a localized copy failure when copying rejects", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        vi.mocked(copyPlainTextToClipboard).mockRejectedValueOnce(new Error("clipboard denied"));
        renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        await screen.findByTestId("ai-thread-summary-result");

        await userEvent.click(screen.getByTestId("ai-thread-summary-copy-summary"));

        expect(await screen.findByTestId("ai-thread-summary-copy-failed")).toHaveTextContent(
            _t("neboer|summarize|copy_failed"),
        );
    });

    it("shows the privacy notice and does not send anything until Generate summary is clicked", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        renderDialog();

        expect(screen.getByTestId("ai-thread-summary-privacy-notice")).toHaveTextContent(
            _t("neboer|summarize|privacy_notice"),
        );
        expect(screen.getByTestId("ai-thread-summary-ready")).toBeInTheDocument();
        expect(screen.getByTestId("dialog-primary-button")).toHaveTextContent(_t("neboer|summarize|generate"));
        expect(summarizeSegments).not.toHaveBeenCalled();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(summarizeSegments).toHaveBeenCalledTimes(1);
        const [segments, options] = vi.mocked(summarizeSegments).mock.calls[0];
        expect(segments.length).toBe(3);
        for (const segment of segments) {
            expect(Object.keys(segment).sort()).toEqual(["body", "sender", "timestamp"]);
            expect(segment.body.trim().length).toBeGreaterThan(0);
            expect(segment.sender).toBeTruthy();
        }
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        expect(await screen.findByTestId("ai-thread-summary-result")).toBeInTheDocument();
    });

    it("renders the summary as plain text, shows metadata and disclaimer, and never writes to the room", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        const { onFinished } = renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(await screen.findByTestId("ai-thread-summary-headline")).toHaveTextContent("Thread headline");
        const overview = screen.getByTestId("ai-thread-summary-overview");
        expect(overview).toHaveTextContent("Overview <b>not html</b>");
        expect(overview.querySelector("b")).toBeNull();
        expect(screen.getByTestId("ai-thread-summary-key-points")).toHaveTextContent("Point one");
        expect(screen.getByTestId("ai-thread-summary-key-points")).toHaveTextContent("Point two");
        expect(screen.getByTestId("ai-thread-summary-provider")).toHaveTextContent(
            _t("neboer|summarize|provider_label", { provider: "Test provider" }),
        );
        expect(screen.getByTestId("ai-thread-summary-model")).toHaveTextContent(
            _t("neboer|summarize|model_label", { model: "Test model" }),
        );
        expect(screen.getByTestId("ai-thread-summary-disclaimer")).toHaveTextContent(
            _t("neboer|summarize|ai_disclaimer"),
        );
        expect(screen.queryByTestId("ai-thread-summary-truncated")).toBeNull();
        expect(mockClient.sendEvent).not.toHaveBeenCalled();
        expect(mockClient.sendMessage).not.toHaveBeenCalled();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(onFinished).toHaveBeenCalledTimes(1);
    });

    it("shows server and client truncation notices", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue({ ...SUMMARY, truncated: true });
        renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(await screen.findByTestId("ai-thread-summary-truncated")).toHaveTextContent(
            _t("neboer|summarize|truncated_notice"),
        );
    });

    it("shows an empty-thread prompt and disables sending when no readable text exists", () => {
        const emptyRoot = mkMessage({
            event: true,
            user: "@alice:example.org",
            room: room.roomId,
            msg: "   ",
            ts: 1,
        });
        renderDialog(emptyRoot);

        expect(screen.getByTestId("ai-thread-summary-empty")).toHaveTextContent(_t("neboer|summarize|empty_thread"));
        expect(screen.getByTestId("dialog-primary-button")).toHaveTextContent(_t("action|close"));
        expect(summarizeSegments).not.toHaveBeenCalled();
    });

    it.each([
        ["not-enabled", "error_not_enabled"],
        ["unauthorized", "error_unauthorized"],
        ["bad-request", "error_bad_request"],
        ["too-large", "error_too_large"],
        ["rate-limited", "error_rate_limited"],
        ["upstream", "error_service_unavailable"],
        ["invalid-response", "error_invalid_response"],
        ["failed", "error_unknown"],
    ] as const)("maps %s errors to localized text without leaking details", async (kind, key) => {
        vi.mocked(summarizeSegments).mockRejectedValue(new AISummarizeError(kind, "failed", "RAW_MODEL_OUTPUT"));
        renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        const error = await screen.findByTestId("ai-thread-summary-error");
        expect(error).toHaveTextContent(_t(`neboer|summarize|${key}`));
        expect(error).not.toHaveTextContent("RAW_MODEL_OUTPUT");
        expect(screen.getByTestId("ai-thread-summary-retry")).toHaveTextContent(_t("neboer|summarize|retry"));
    });

    it("cancels an in-flight request and shows the cancelled state", async () => {
        const getSignal = mockAbortablePendingRequest();
        renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(screen.getByTestId("ai-thread-summary-loading")).toBeInTheDocument();
        expect(screen.getByTestId("dialog-primary-button")).toHaveTextContent(_t("neboer|summarize|loading"));

        await userEvent.click(screen.getByTestId("dialog-cancel-button"));

        expect(getSignal()?.aborted).toBe(true);
        expect(screen.getByTestId("ai-thread-summary-cancelled")).toHaveTextContent(_t("neboer|summarize|cancelled"));
        expect(screen.queryByTestId("ai-thread-summary-result")).toBeNull();
    });

    it("aborts an in-flight request when unmounted", async () => {
        const getSignal = mockAbortablePendingRequest();
        const { unmount } = renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(getSignal()?.aborted).toBe(false);

        unmount();
        expect(getSignal()?.aborted).toBe(true);
    });

    it("reports a localized timeout error when the request takes too long", async () => {
        mockAbortablePendingRequest();
        renderDialog(rootEvent, { timeoutMs: 20 });

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        const error = await screen.findByTestId("ai-thread-summary-error");
        expect(error).toHaveTextContent(_t("neboer|summarize|error_timeout"));
    });

    it("copies the full summary and individual key points", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        await screen.findByTestId("ai-thread-summary-result");

        await userEvent.click(screen.getByTestId("ai-thread-summary-copy-summary"));
        expect(copyPlainTextToClipboard).toHaveBeenCalledWith(formatSummaryAsText(SUMMARY));
        await waitFor(() =>
            expect(screen.getByTestId("ai-thread-summary-copy-summary")).toHaveTextContent(
                _t("neboer|summarize|copied"),
            ),
        );

        await userEvent.click(screen.getByTestId("ai-thread-summary-copy-point-1"));
        expect(copyPlainTextToClipboard).toHaveBeenCalledWith("Point two");
        await waitFor(() =>
            expect(screen.getByTestId("ai-thread-summary-copy-point-1")).toHaveTextContent(
                _t("neboer|summarize|copied"),
            ),
        );
    });

    it("opens the dialog from the thread summary button", async () => {
        const createDialogSpy = vi.spyOn(Modal, "createDialog").mockImplementation(() => ({}) as never);
        render(<AIThreadSummaryButton room={room} mxEvent={rootEvent} />);

        const button = screen.getByTestId("ai-thread-summary-button");
        expect(button).toHaveAccessibleName(_t("neboer|summarize|action"));
        await userEvent.click(button);

        expect(createDialogSpy).toHaveBeenCalledWith(AIThreadSummaryDialog, { room, mxEvent: rootEvent });
        createDialogSpy.mockRestore();
    });
});
