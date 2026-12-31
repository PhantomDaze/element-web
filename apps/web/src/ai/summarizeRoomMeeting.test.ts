/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { describe, expect, it, vi } from "vitest";
import {
    ClientPrefix,
    MatrixError,
    Method,
    MsgType,
    RelationType,
    type IContent,
    type MatrixClient,
    type MatrixEvent,
    type Room,
} from "matrix-js-sdk/src/matrix";

import { _t } from "../languageHandler";
import {
    AISummarizeError,
    MAX_SUMMARY_DECISIONS,
    MAX_SUMMARY_SEGMENT_CHARS,
    MAX_SUMMARY_SEGMENTS,
    MAX_SUMMARY_TOTAL_CHARS,
    SUMMARY_MODE_MEETING,
    SUMMARY_MODE_ROOM,
    SUMMARIZE_PATH,
    buildSummarizePayload,
    collectRoomSummaryInput,
    collectRoomSummarySegments,
    formatSummaryAsText,
    getSummaryUserMessage,
    normalizeSummarizeResponse,
    splitMeetingTranscript,
    summarizeMeetingTranscript,
    summarizeRoom,
    summarizeSegments,
} from "./summarize";

interface EventOptions {
    id: string;
    body?: string;
    sender?: string;
    msgtype?: string;
    type?: string;
    ts?: number;
    redacted?: boolean;
    decryptionFailure?: boolean;
    encrypted?: boolean;
    decrypted?: boolean;
    replaceTarget?: string;
    replaceBody?: string;
    threadRootId?: string;
    roomId?: string;
}

function makeEvent(options: EventOptions): MatrixEvent {
    const isReplace = options.replaceTarget !== undefined;
    const baseBody = options.body ?? "";
    const replaceContent: IContent = isReplace
        ? {
              "msgtype": MsgType.Text,
              "body": `* ${options.replaceBody ?? baseBody}`,
              "m.new_content": {
                  msgtype: options.msgtype ?? MsgType.Text,
                  body: options.replaceBody ?? baseBody,
              },
              "m.relates_to": {
                  rel_type: RelationType.Replace,
                  event_id: options.replaceTarget!,
              },
          }
        : { msgtype: options.msgtype ?? MsgType.Text, body: baseBody };
    const encrypted = options.encrypted ?? false;
    const decrypted = options.decrypted ?? true;

    return {
        getId: () => options.id,
        getSender: () => options.sender ?? "@alice:example.org",
        getTs: () => options.ts ?? 0,
        getType: () => options.type ?? "m.room.message",
        isEncrypted: () => encrypted,
        getClearContent: () => (encrypted && decrypted ? replaceContent : null),
        getContent: () => replaceContent,
        getOriginalContent: () => replaceContent,
        isRedacted: () => options.redacted ?? false,
        isDecryptionFailure: () => options.decryptionFailure ?? false,
        isRelation: (relType?: string) => isReplace && (!relType || relType === RelationType.Replace),
        getRelation: () => (isReplace ? { rel_type: RelationType.Replace, event_id: options.replaceTarget! } : null),
        getAssociatedId: () => options.replaceTarget,
        threadRootId: options.threadRootId,
        getRoomId: () => options.roomId,
    } as unknown as MatrixEvent;
}

function createMockClient(authedRequest: ReturnType<typeof vi.fn>): MatrixClient {
    return { http: { authedRequest } } as unknown as MatrixClient;
}

describe("collectRoomSummarySegments", () => {
    it("collects readable room messages in order and skips unusable, thread and foreign events", () => {
        const roomId = "!room:example.org";
        const m1 = makeEvent({ id: "$1", body: "first", ts: 1000, roomId });
        const m2 = makeEvent({ id: "$2", body: "second", ts: 2000, roomId, sender: "@bob:example.org" });
        const edit = makeEvent({
            id: "$edit",
            replaceTarget: "$1",
            replaceBody: "first edited",
            ts: 3000,
            roomId,
        });
        const redacted = makeEvent({ id: "$red", body: "gone", redacted: true, ts: 2500, roomId });
        const failed = makeEvent({ id: "$fail", body: "secret", decryptionFailure: true, ts: 2600, roomId });
        const undecrypted = makeEvent({
            id: "$enc",
            body: "ciphertext",
            encrypted: true,
            decrypted: false,
            ts: 2700,
            roomId,
        });
        const image = makeEvent({ id: "$img", body: "img", msgtype: MsgType.Image, ts: 2800, roomId });
        const threadReply = makeEvent({
            id: "$thread",
            body: "thread reply",
            ts: 2900,
            roomId,
            threadRootId: "$1",
        });
        const foreign = makeEvent({ id: "$foreign", body: "foreign", ts: 3100, roomId: "!other:example.org" });
        const empty = makeEvent({ id: "$empty", body: "   ", ts: 3200, roomId });

        const result = collectRoomSummarySegments(
            [m2, image, m1, redacted, failed, undecrypted, threadReply, foreign, edit, empty],
            roomId,
        );

        expect(result.segments).toEqual([
            { sender: "@alice:example.org", timestamp: 1000, body: "first edited" },
            { sender: "@bob:example.org", timestamp: 2000, body: "second" },
        ]);
        expect(result.truncated).toBe(false);
        expect(result.droppedSegments).toBe(0);
        expect(result.totalChars).toBe("first edited".length + "second".length);
    });

    it("applies room budget limits while preserving chronological order", () => {
        const events = Array.from({ length: 5 }, (_, i) =>
            makeEvent({ id: `$${i}`, body: `msg ${i}`, ts: 1000 + i, roomId: "!room:example.org" }),
        );
        const result = collectRoomSummarySegments(events, "!room:example.org", { maxSegments: 3 });
        expect(result.segments.map((s) => s.body)).toEqual(["msg 2", "msg 3", "msg 4"]);
        expect(result.truncated).toBe(true);
        expect(result.droppedSegments).toBe(2);

        const charLimited = collectRoomSummarySegments(events, "!room:example.org", { maxTotalChars: 10 });
        expect(charLimited.totalChars).toBeLessThanOrEqual(10);
        expect(charLimited.truncated).toBe(true);
    });

    it("reads only the loaded live timeline of the current room without fetching history", () => {
        const events = [
            makeEvent({ id: "$1", body: "loaded", ts: 1000, roomId: "!room:example.org" }),
            makeEvent({ id: "$2", body: "foreign", ts: 2000, roomId: "!other:example.org" }),
        ];
        const getEvents = vi.fn(() => events);
        const room = {
            roomId: "!room:example.org",
            getLiveTimeline: vi.fn(() => ({ getEvents })),
        } as unknown as Room;

        const result = collectRoomSummaryInput(room);
        expect(result.segments.map((s) => s.body)).toEqual(["loaded"]);
        expect(room.getLiveTimeline).toHaveBeenCalledTimes(1);
        expect(getEvents).toHaveBeenCalledTimes(1);
    });

    it("returns an empty collection when no readable room text is loaded", () => {
        const room = {
            roomId: "!room:example.org",
            getLiveTimeline: vi.fn(() => ({
                getEvents: () => [makeEvent({ id: "$img", msgtype: MsgType.Image, body: "img" })],
            })),
        } as unknown as Room;
        expect(collectRoomSummaryInput(room)).toEqual({
            segments: [],
            truncated: false,
            droppedSegments: 0,
            totalChars: 0,
        });
    });
});

describe("splitMeetingTranscript", () => {
    it("splits pasted text by paragraphs and lines and trims empty content", () => {
        const result = splitMeetingTranscript("  First line\nSecond line\n\n\n  Second paragraph  \n");
        expect(result.segments.map((s) => s.body)).toEqual(["First line", "Second line", "Second paragraph"]);
        expect(result.segments.every((s) => s.sender === "" && s.timestamp === 0)).toBe(true);
        expect(result.truncated).toBe(false);
        expect(result.totalChars).toBe("First line".length + "Second line".length + "Second paragraph".length);
    });

    it("chunks long lines to the per-segment limit without dropping content", () => {
        const result = splitMeetingTranscript("abcdefghijklmnopqrstuvwxyz", { maxSegmentChars: 10 });
        expect(result.segments.length).toBeGreaterThan(1);
        expect(result.segments.every((s) => s.body.length <= 10)).toBe(true);
        expect(result.segments.map((s) => s.body).join("")).toBe("abcdefghijklmnopqrstuvwxyz");
        expect(result.truncated).toBe(false);
    });

    it("keeps the beginning within the total budget and flags truncation", () => {
        const lines = Array.from({ length: 5 }, (_, i) => `line ${i}`).join("\n");
        const result = splitMeetingTranscript(lines, { maxTotalChars: 12 });
        expect(result.truncated).toBe(true);
        expect(result.totalChars).toBeLessThanOrEqual(12);
        expect(result.segments[0].body.startsWith("line 0")).toBe(true);
    });

    it("enforces the default server-aligned budget of 200 segments and 16,000 characters", () => {
        const text = Array.from({ length: 300 }, (_, i) => `entry ${i} ${"x".repeat(90)}`).join("\n");
        const result = splitMeetingTranscript(text);
        expect(result.truncated).toBe(true);
        expect(result.segments.length).toBeLessThanOrEqual(MAX_SUMMARY_SEGMENTS);
        expect(result.totalChars).toBeLessThanOrEqual(MAX_SUMMARY_TOTAL_CHARS);
        for (const segment of result.segments) {
            expect(segment.body.length).toBeLessThanOrEqual(MAX_SUMMARY_SEGMENT_CHARS);
        }
    });

    it("returns an empty collection for whitespace-only input", () => {
        expect(splitMeetingTranscript(" \n\n  ")).toEqual({
            segments: [],
            truncated: false,
            droppedSegments: 0,
            totalChars: 0,
        });
    });
});

describe("room and meeting payloads", () => {
    it("builds room payload with mode room and meeting payload with body-only segments", () => {
        const roomPayload = buildSummarizePayload([{ sender: "@a:example.org", timestamp: 1234, body: "hello" }], {
            language: "en_EN",
            title: " Room title ",
            mode: SUMMARY_MODE_ROOM,
        });
        expect(roomPayload).toEqual({
            mode: "room",
            language: "en",
            title: "Room title",
            segments: [{ sender: "@a:example.org", timestamp: 1234, body: "hello" }],
        });

        const meetingPayload = buildSummarizePayload([{ sender: "", timestamp: 0, body: "meeting text" }], {
            language: "zh_CN",
            title: " Meeting ",
            mode: SUMMARY_MODE_MEETING,
        });
        expect(meetingPayload).toEqual({
            mode: "meeting",
            language: "zh-Hans",
            title: "Meeting",
            segments: [{ body: "meeting text" }],
        });
        expect(Object.keys(meetingPayload.segments[0]).sort()).toEqual(["body"]);
    });

    it("never builds an over-budget meeting payload", () => {
        const segments = Array.from({ length: MAX_SUMMARY_SEGMENTS + 20 }, (_, i) => ({
            sender: "",
            timestamp: 0,
            body: `${i}:${"y".repeat(MAX_SUMMARY_SEGMENT_CHARS)}`,
        }));
        const payload = buildSummarizePayload(segments, { mode: SUMMARY_MODE_MEETING, language: "en_EN" });
        expect(payload.segments.length).toBeLessThanOrEqual(MAX_SUMMARY_SEGMENTS);
        expect(payload.segments.reduce((total, s) => total + s.body.length, 0)).toBeLessThanOrEqual(
            MAX_SUMMARY_TOTAL_CHARS,
        );
        expect(payload.segments.every((s) => s.body.length <= MAX_SUMMARY_SEGMENT_CHARS)).toBe(true);
    });
});

describe("meeting response validation", () => {
    it("accepts and normalizes decisions for meeting responses", () => {
        const response = normalizeSummarizeResponse(
            {
                headline: "Headline",
                overview: "Overview",
                key_points: ["Point"],
                decisions: [" Adopt plan ", "", "Follow up"],
                provider: " provider ",
                model: " model ",
                truncated: false,
            },
            { mode: SUMMARY_MODE_MEETING },
        );
        expect(response.decisions).toEqual(["Adopt plan", "Follow up"]);
        expect(response.keyPoints).toEqual(["Point"]);
    });

    it.each([
        ["missing decisions", { headline: "h", overview: "o", key_points: [] }],
        ["decisions not array", { headline: "h", overview: "o", key_points: [], decisions: "none" }],
        ["non-string decision", { headline: "h", overview: "o", key_points: [], decisions: ["ok", 2] }],
    ])("rejects invalid meeting responses: %s", (_name, raw) => {
        expect(() => normalizeSummarizeResponse(raw, { mode: SUMMARY_MODE_MEETING })).toThrowError(AISummarizeError);
    });

    it("allows a meeting response with only decisions and caps oversized decisions", () => {
        const onlyDecisions = normalizeSummarizeResponse(
            { headline: "", overview: "", key_points: [], decisions: ["Only decision"], truncated: false },
            { mode: SUMMARY_MODE_MEETING },
        );
        expect(onlyDecisions.decisions).toEqual(["Only decision"]);

        const capped = normalizeSummarizeResponse(
            {
                headline: "h",
                overview: "o",
                key_points: [],
                decisions: Array.from({ length: MAX_SUMMARY_DECISIONS + 5 }, (_, i) => `d${i}`),
                truncated: false,
            },
            { mode: SUMMARY_MODE_MEETING },
        );
        expect(capped.decisions).toHaveLength(MAX_SUMMARY_DECISIONS);
        expect(capped.truncated).toBe(true);
    });

    it("does not expose decisions for thread or room responses", () => {
        const response = normalizeSummarizeResponse({
            headline: "h",
            overview: "o",
            key_points: [],
            decisions: ["ignored"],
            truncated: false,
        });
        expect(response.decisions).toBeUndefined();
        expect("decisions" in response).toBe(false);
    });

    it("formats decisions when copying meeting notes", () => {
        const text = formatSummaryAsText({
            headline: "Meeting",
            overview: "Overview",
            keyPoints: ["Point"],
            decisions: ["Decision A"],
            truncated: false,
        });
        expect(text).toContain(_t("neboer|summarize|decisions_label"));
        expect(text).toContain("- Decision A");
    });
});

describe("summarizeSegments with room and meeting modes", () => {
    const segments = [{ sender: "@alice:example.org", timestamp: 1767000000000, body: "hello" }];

    it("posts mode room and mode meeting payloads", async () => {
        const authedRequest = vi.fn(async (..._args: unknown[]) => ({
            headline: "h",
            overview: "o",
            key_points: [],
            decisions: [],
        }));
        const client = createMockClient(authedRequest);

        await summarizeSegments(segments, { client, mode: SUMMARY_MODE_ROOM, language: "en_EN" });
        expect(authedRequest.mock.calls[0][1]).toBe(SUMMARIZE_PATH);
        expect(authedRequest.mock.calls[0][0]).toBe(Method.Post);
        expect(authedRequest.mock.calls[0][4]).toMatchObject({ prefix: ClientPrefix.Unstable });
        expect(authedRequest.mock.calls[0][3]).toMatchObject({ mode: "room", language: "en" });

        await summarizeSegments(segments, { client, mode: SUMMARY_MODE_MEETING, language: "en_EN" });
        expect(authedRequest.mock.calls[1][3]).toEqual({
            mode: "meeting",
            language: "en",
            segments: [{ body: "hello" }],
        });
    });

    it("returns meeting decisions and validates them", async () => {
        const authedRequest = vi
            .fn()
            .mockResolvedValueOnce({
                headline: "h",
                overview: "o",
                key_points: ["p"],
                decisions: ["d1"],
                provider: "p",
                model: "m",
                truncated: false,
            })
            .mockResolvedValueOnce({ headline: "h", overview: "o", key_points: [] });
        const client = createMockClient(authedRequest);

        const response = await summarizeSegments(segments, { client, mode: SUMMARY_MODE_MEETING, language: "en_EN" });
        expect(response.decisions).toEqual(["d1"]);

        await expect(
            summarizeSegments(segments, { client, mode: SUMMARY_MODE_MEETING, language: "en_EN" }),
        ).rejects.toMatchObject({ kind: "invalid-response" });
    });

    it("maps errors the same way for room and meeting requests", async () => {
        const authedRequest = vi.fn(async () => {
            throw new MatrixError({ errcode: "M_UNKNOWN", error: "RAW_DETAIL" }, 503);
        });
        const client = createMockClient(authedRequest);
        let thrown: unknown;
        try {
            await summarizeSegments(segments, { client, mode: SUMMARY_MODE_MEETING, language: "en_EN" });
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toMatchObject({ kind: "upstream", httpStatus: 503 });
        expect(getSummaryUserMessage(thrown, SUMMARY_MODE_MEETING)).toBe(
            _t("neboer|summarize|error_service_unavailable"),
        );
    });
});

describe("summarizeRoom and summarizeMeetingTranscript", () => {
    it("summarizes the loaded room timeline with mode room", async () => {
        const events = [makeEvent({ id: "$1", body: "room message", ts: 1000, roomId: "!room:example.org" })];
        const room = {
            roomId: "!room:example.org",
            getLiveTimeline: vi.fn(() => ({ getEvents: () => events })),
        } as unknown as Room;
        const authedRequest = vi.fn(async (..._args: unknown[]) => ({
            headline: "h",
            overview: "o",
            key_points: [],
        }));
        const client = createMockClient(authedRequest);

        await summarizeRoom(room, { client, language: "en_EN" });
        expect(authedRequest).toHaveBeenCalledTimes(1);
        expect(authedRequest.mock.calls[0][3]).toEqual({
            mode: "room",
            language: "en",
            segments: [{ sender: "@alice:example.org", timestamp: 1000, body: "room message" }],
        });
    });

    it("throws empty without sending when the room has no readable text", async () => {
        const room = {
            roomId: "!room:example.org",
            getLiveTimeline: vi.fn(() => ({ getEvents: () => [] })),
        } as unknown as Room;
        const authedRequest = vi.fn();
        await expect(summarizeRoom(room, { client: createMockClient(authedRequest) })).rejects.toMatchObject({
            kind: "empty",
        });
        expect(authedRequest).not.toHaveBeenCalled();
    });

    it("summarizes a meeting transcript with mode meeting and returns decisions", async () => {
        const authedRequest = vi.fn(async (..._args: unknown[]) => ({
            headline: "Meeting",
            overview: "Overview",
            key_points: ["Point"],
            decisions: ["Decision"],
            truncated: false,
        }));
        const client = createMockClient(authedRequest);

        const response = await summarizeMeetingTranscript("Line one\nLine two", {
            client,
            language: "en_EN",
            title: " Sync ",
        });
        expect(response.decisions).toEqual(["Decision"]);
        expect(authedRequest.mock.calls[0][3]).toEqual({
            mode: "meeting",
            language: "en",
            title: "Sync",
            segments: [{ body: "Line one" }, { body: "Line two" }],
        });
    });

    it("throws empty without sending for blank meeting text", async () => {
        const authedRequest = vi.fn();
        await expect(
            summarizeMeetingTranscript("   ", { client: createMockClient(authedRequest) }),
        ).rejects.toMatchObject({ kind: "empty" });
        expect(authedRequest).not.toHaveBeenCalled();
    });

    it("maps mode-specific empty and too-large messages", () => {
        expect(getSummaryUserMessage(new AISummarizeError("empty", "x"), SUMMARY_MODE_ROOM)).toBe(
            _t("neboer|summarize|empty_room"),
        );
        expect(getSummaryUserMessage(new AISummarizeError("empty", "x"), SUMMARY_MODE_MEETING)).toBe(
            _t("neboer|summarize|empty_meeting"),
        );
        expect(getSummaryUserMessage(new AISummarizeError("too-large", "x"), SUMMARY_MODE_ROOM)).toBe(
            _t("neboer|summarize|error_too_large_room"),
        );
        expect(getSummaryUserMessage(new AISummarizeError("too-large", "x"), SUMMARY_MODE_MEETING)).toBe(
            _t("neboer|summarize|error_too_large_meeting"),
        );
    });
});
