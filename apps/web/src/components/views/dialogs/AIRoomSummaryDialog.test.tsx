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
import { copyPlainTextToClipboard } from "@element-hq/element-web-shared-utils";

import { _t } from "../../../languageHandler";
import { MatrixClientPeg } from "../../../MatrixClientPeg";
import {
    AISummarizeError,
    formatSummaryAsText,
    summarizeSegments,
    type SummarizeResponse,
} from "../../../ai/summarize";
import AIRoomSummaryDialog, { type AIRoomSummaryDialogProps } from "./AIRoomSummaryDialog";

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
    headline: "Room headline",
    overview: "Overview <b>not html</b>",
    keyPoints: ["Point one", "Point two"],
    provider: "Test provider",
    model: "Test model",
    truncated: false,
};

describe("AIRoomSummaryDialog", () => {
    let mockClient: MatrixClient;
    let room: Room;
    let events: MatrixEvent[];

    beforeEach(() => {
        vi.clearAllMocks();
        stubClient();
        mockClient = vi.mocked(MatrixClientPeg.safeGet());
        vi.mocked(copyPlainTextToClipboard).mockResolvedValue(true);
        vi.mocked(summarizeSegments).mockReset();

        room = new Room("!room:example.org", mockClient, mockClient.getUserId() ?? "", {
            pendingEventOrdering: PendingEventOrdering.Detached,
        });
        events = [
            mkMessage({
                event: true,
                id: "$m1",
                user: "@alice:example.org",
                room: room.roomId,
                msg: "First",
                ts: 1000,
            }),
            mkMessage({ event: true, id: "$m2", user: "@bob:example.org", room: room.roomId, msg: "Second", ts: 2000 }),
            mkMessage({
                event: true,
                id: "$m3",
                user: "@alice:example.org",
                room: room.roomId,
                msg: "Third",
                ts: 3000,
            }),
        ];
        vi.spyOn(room, "getLiveTimeline").mockReturnValue({
            getEvents: () => events,
        } as unknown as ReturnType<Room["getLiveTimeline"]>);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function renderDialog(props: Partial<AIRoomSummaryDialogProps> = {}): {
        onFinished: ReturnType<typeof vi.fn>;
        unmount: () => void;
    } {
        const onFinished = vi.fn();
        const { unmount } = render(<AIRoomSummaryDialog room={room} onFinished={onFinished} {...props} />);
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

    it("discloses loaded room message text and metadata without promising deletion", () => {
        renderDialog();
        const notice = screen.getByTestId("ai-room-summary-privacy-notice").textContent ?? "";
        expect(notice).toContain(_t("neboer|summarize|room_privacy_notice"));
        expect(notice).toMatch(/sender/i);
        expect(notice).toMatch(/timestamp/i);
        expect(notice).not.toMatch(/does not store/i);
        expect(notice).not.toContain("不会保存");
    });

    it("does not send anything until Generate summary is clicked", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        renderDialog();

        expect(screen.getByTestId("ai-room-summary-ready")).toBeInTheDocument();
        expect(screen.getByTestId("ai-room-summary-privacy-notice")).toBeInTheDocument();
        expect(screen.getByTestId("dialog-primary-button")).toHaveTextContent(_t("neboer|summarize|generate"));
        expect(summarizeSegments).not.toHaveBeenCalled();

        await userEvent.type(screen.getByTestId("ai-room-summary-title"), "Weekly sync");
        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(summarizeSegments).toHaveBeenCalledTimes(1);
        const [segments, options] = vi.mocked(summarizeSegments).mock.calls[0];
        expect(segments.map((segment) => segment.body)).toEqual(["First", "Second", "Third"]);
        expect(options).toMatchObject({ mode: "room", title: "Weekly sync" });
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        expect(await screen.findByTestId("ai-room-summary-result")).toBeInTheDocument();
    });

    it("renders room summary as plain text with metadata, disclaimer and no room write-back", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        const { onFinished } = renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(await screen.findByTestId("ai-room-summary-headline")).toHaveTextContent("Room headline");
        const overview = screen.getByTestId("ai-room-summary-overview");
        expect(overview).toHaveTextContent("Overview <b>not html</b>");
        expect(overview.querySelector("b")).toBeNull();
        expect(screen.getByTestId("ai-room-summary-key-points")).toHaveTextContent("Point one");
        expect(screen.getByTestId("ai-room-summary-provider")).toHaveTextContent("Test provider");
        expect(screen.getByTestId("ai-room-summary-model")).toHaveTextContent("Test model");
        expect(screen.getByTestId("ai-room-summary-disclaimer")).toHaveTextContent(
            _t("neboer|summarize|ai_disclaimer"),
        );
        expect(screen.queryByTestId("ai-room-summary-truncated")).toBeNull();
        expect(mockClient.sendEvent).not.toHaveBeenCalled();
        expect(mockClient.sendMessage).not.toHaveBeenCalled();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(onFinished).toHaveBeenCalledTimes(1);
    });

    it("shows server and client truncation notices", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue({ ...SUMMARY, truncated: true });
        events = Array.from({ length: 5 }, (_, i) =>
            mkMessage({
                event: true,
                id: `$big${i}`,
                user: "@alice:example.org",
                room: room.roomId,
                msg: "x".repeat(5000),
                ts: 1000 + i,
            }),
        );
        renderDialog();

        expect(screen.getByTestId("ai-room-summary-client-truncated")).toHaveTextContent(
            _t("neboer|summarize|client_truncated_hint"),
        );
        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(await screen.findByTestId("ai-room-summary-truncated")).toHaveTextContent(
            _t("neboer|summarize|truncated_notice_general"),
        );
        expect(screen.getByTestId("ai-room-summary-client-truncated")).toBeInTheDocument();
    });

    it("shows an empty-room prompt and disables sending when no readable text is loaded", () => {
        events = [];
        renderDialog();

        expect(screen.getByTestId("ai-room-summary-empty")).toHaveTextContent(_t("neboer|summarize|empty_room"));
        expect(screen.getByTestId("dialog-primary-button")).toHaveTextContent(_t("action|close"));
        expect(summarizeSegments).not.toHaveBeenCalled();
    });

    it("ignores rapid double clicks while a request is already in flight", async () => {
        const getSignal = mockAbortablePendingRequest();
        renderDialog();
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

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(screen.getByTestId("ai-room-summary-loading")).toBeInTheDocument();
        await userEvent.click(screen.getByTestId("dialog-cancel-button"));

        expect(getSignal()?.aborted).toBe(true);
        expect(screen.getByTestId("ai-room-summary-cancelled")).toBeInTheDocument();

        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        await userEvent.click(screen.getByTestId("ai-room-summary-retry"));
        expect(await screen.findByTestId("ai-room-summary-result")).toBeInTheDocument();
        expect(summarizeSegments).toHaveBeenCalledTimes(2);
    });

    it("aborts an in-flight request when unmounted", async () => {
        const getSignal = mockAbortablePendingRequest();
        const { unmount } = renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(getSignal()?.aborted).toBe(false);
        unmount();
        expect(getSignal()?.aborted).toBe(true);
    });

    it("reports a localized timeout error", async () => {
        mockAbortablePendingRequest();
        renderDialog({ timeoutMs: 20 });

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(await screen.findByTestId("ai-room-summary-error")).toHaveTextContent(
            _t("neboer|summarize|error_timeout"),
        );
    });

    it("maps errors to localized text without leaking details", async () => {
        vi.mocked(summarizeSegments).mockRejectedValue(new AISummarizeError("too-large", "failed", "RAW_OUTPUT"));
        renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        const error = await screen.findByTestId("ai-room-summary-error");
        expect(error).toHaveTextContent(_t("neboer|summarize|error_too_large_room"));
        expect(error).not.toHaveTextContent("RAW_OUTPUT");
    });

    it("copies the full summary and reports copy failure", async () => {
        vi.mocked(summarizeSegments).mockResolvedValue(SUMMARY);
        renderDialog();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        await screen.findByTestId("ai-room-summary-result");

        await userEvent.click(screen.getByTestId("ai-room-summary-copy-summary"));
        expect(copyPlainTextToClipboard).toHaveBeenCalledWith(formatSummaryAsText(SUMMARY));
        await waitFor(() =>
            expect(screen.getByTestId("ai-room-summary-copy-summary")).toHaveTextContent(_t("neboer|summarize|copied")),
        );

        vi.mocked(copyPlainTextToClipboard).mockRejectedValueOnce(new Error("denied"));
        await userEvent.click(screen.getByTestId("ai-room-summary-copy-point-0"));
        expect(await screen.findByTestId("ai-room-summary-copy-failed")).toHaveTextContent(
            _t("neboer|summarize|copy_failed"),
        );
    });
});
