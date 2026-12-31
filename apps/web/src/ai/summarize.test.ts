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
    MAX_SUMMARY_HEADLINE_CHARS,
    MAX_SUMMARY_KEY_POINT_CHARS,
    MAX_SUMMARY_KEY_POINTS,
    MAX_SUMMARY_OVERVIEW_CHARS,
    MAX_SUMMARY_SEGMENT_CHARS,
    MAX_SUMMARY_SEGMENTS,
    MAX_SUMMARY_TOTAL_CHARS,
    SUMMARIZE_PATH,
    buildSummarizePayload,
    collectThreadSummaryInput,
    collectThreadSummarySegments,
    formatSummaryAsText,
    getSummaryUserMessage,
    limitSummarySegments,
    normalizeSummarizeResponse,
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
    replaceContent?: IContent;
    contentOverride?: IContent;
    threadRootId?: string;
    roomId?: string;
}

function makeEvent(options: EventOptions): MatrixEvent {
    const isReplace = options.replaceTarget !== undefined;
    const baseBody = options.body ?? "";
    const baseContent: IContent = {
        msgtype: options.msgtype ?? MsgType.Text,
        body: baseBody,
    };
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
        : baseContent;
    const content = options.contentOverride ?? replaceContent;
    const encrypted = options.encrypted ?? false;
    const decrypted = options.decrypted ?? true;

    return {
        getId: () => options.id,
        getSender: () => options.sender ?? "@alice:example.org",
        getTs: () => options.ts ?? 0,
        getType: () => options.type ?? "m.room.message",
        isEncrypted: () => encrypted,
        getClearContent: () => (encrypted && decrypted ? content : null),
        getContent: () => content,
        getOriginalContent: () => content,
        isRedacted: () => options.redacted ?? false,
        isDecryptionFailure: () => options.decryptionFailure ?? false,
        isRelation: (relType?: string) => isReplace && (!relType || relType === RelationType.Replace),
        getRelation: () =>
            isReplace
                ? {
                      rel_type: RelationType.Replace,
                      event_id: options.replaceTarget!,
                  }
                : null,
        getAssociatedId: () => options.replaceTarget,
        threadRootId: options.threadRootId,
        getRoomId: () => options.roomId,
    } as unknown as MatrixEvent;
}

function createMockClient(authedRequest: ReturnType<typeof vi.fn>): MatrixClient {
    return { http: { authedRequest } } as unknown as MatrixClient;
}

describe("collectThreadSummarySegments", () => {
    it("collects root and replies in chronological order and skips unusable messages", () => {
        const root = makeEvent({ id: "$root", body: "root", ts: 1000, sender: "@alice:example.org" });
        const reply1 = makeEvent({ id: "$r1", body: "reply 1", ts: 2000, sender: "@bob:example.org" });
        const image = makeEvent({ id: "$img", body: "img", msgtype: MsgType.Image, ts: 2500 });
        const redacted = makeEvent({ id: "$redacted", body: "gone", redacted: true, ts: 2600 });
        const decryptionFailure = makeEvent({ id: "$failed", body: "secret", decryptionFailure: true, ts: 2700 });
        const undecrypted = makeEvent({
            id: "$encrypted",
            body: "ciphertext",
            encrypted: true,
            decrypted: false,
            ts: 2800,
        });
        const empty = makeEvent({ id: "$empty", body: "   ", ts: 2900 });
        const notice = makeEvent({ id: "$notice", body: "notice", msgtype: MsgType.Notice, ts: 2950 });
        const reply2 = makeEvent({ id: "$r2", body: "reply 2", ts: 3000, sender: "@alice:example.org" });
        const duplicateRoot = makeEvent({ id: "$root", body: "dup root", ts: 9999 });

        // 故意打乱传入顺序，结果应按时间戳排序且根事件优先去重
        const result = collectThreadSummarySegments(
            [reply2, image, reply1, redacted, decryptionFailure, undecrypted, empty, notice, duplicateRoot],
            root,
        );

        expect(result.segments).toEqual([
            { sender: "@alice:example.org", timestamp: 1000, body: "root" },
            { sender: "@bob:example.org", timestamp: 2000, body: "reply 1" },
            { sender: "@alice:example.org", timestamp: 2950, body: "notice" },
            { sender: "@alice:example.org", timestamp: 3000, body: "reply 2" },
        ]);
        expect(result.truncated).toBe(false);
        expect(result.droppedSegments).toBe(0);
        expect(result.totalChars).toBe("root".length + "reply 1".length + "notice".length + "reply 2".length);

        // 提交数据只包含 sender/timestamp/body，不携带事件 ID
        const payload = buildSummarizePayload(result.segments, { language: "en_EN" });
        for (const segment of payload.segments) {
            expect(Object.keys(segment).sort()).toEqual(["body", "sender", "timestamp"]);
        }
    });

    it("uses successfully decrypted clear text for encrypted messages", () => {
        const encrypted = makeEvent({
            id: "$enc",
            body: "decrypted body",
            encrypted: true,
            decrypted: true,
            ts: 1000,
        });
        const result = collectThreadSummarySegments([encrypted]);
        expect(result.segments).toEqual([{ sender: "@alice:example.org", timestamp: 1000, body: "decrypted body" }]);
    });

    it("applies the newest valid edit and skips replacement events as segments", () => {
        const root = makeEvent({ id: "$root", body: "original", ts: 1000, sender: "@alice:example.org" });
        const reply = makeEvent({ id: "$reply", body: "reply", ts: 1500, sender: "@bob:example.org" });
        const edit1 = makeEvent({
            id: "$edit1",
            replaceTarget: "$root",
            replaceBody: "first edit",
            ts: 2000,
            sender: "@alice:example.org",
        });
        const edit2 = makeEvent({
            id: "$edit2",
            replaceTarget: "$root",
            replaceBody: "second edit",
            ts: 3000,
            sender: "@alice:example.org",
        });
        const redactedEdit = makeEvent({
            id: "$edit3",
            replaceTarget: "$root",
            replaceBody: "redacted edit",
            redacted: true,
            ts: 4000,
            sender: "@alice:example.org",
        });

        const result = collectThreadSummarySegments([root, edit1, reply, redactedEdit, edit2], root);
        expect(result.segments).toEqual([
            { sender: "@alice:example.org", timestamp: 1000, body: "second edit" },
            { sender: "@bob:example.org", timestamp: 1500, body: "reply" },
        ]);
    });

    it("keeps the original text for a malformed edit without m.new_content", () => {
        const root = makeEvent({ id: "$root", body: "original", ts: 1000 });
        const malformedEdit = makeEvent({
            id: "$edit",
            replaceTarget: "$root",
            contentOverride: {
                "msgtype": MsgType.Text,
                "body": "* not real content",
                "m.relates_to": { rel_type: RelationType.Replace, event_id: "$root" },
            },
            ts: 2000,
        });

        const result = collectThreadSummarySegments([root, malformedEdit], root);
        expect(result.segments.map((segment) => segment.body)).toEqual(["original"]);
    });

    it("uses SDK-applied replacement content on the original event", () => {
        const root = makeEvent({
            id: "$root",
            contentOverride: { msgtype: MsgType.Text, body: "edited via sdk" },
            ts: 1000,
        });
        const result = collectThreadSummarySegments([root]);
        expect(result.segments[0].body).toBe("edited via sdk");
    });

    it("filters out events from another room when the root identifies the room", () => {
        const root = makeEvent({ id: "$root", body: "root", ts: 1000, roomId: "!room:example.org" });
        const reply = makeEvent({ id: "$reply", body: "reply", ts: 2000, roomId: "!room:example.org" });
        const foreign = makeEvent({ id: "$foreign", body: "foreign", ts: 3000, roomId: "!other:example.org" });

        const result = collectThreadSummarySegments([root, reply, foreign], root);
        expect(result.segments.map((segment) => segment.body)).toEqual(["root", "reply"]);
    });

    it("returns an empty collection when there is no usable text", () => {
        const image = makeEvent({ id: "$img", body: "img", msgtype: MsgType.Image });
        const redacted = makeEvent({ id: "$redacted", body: "gone", redacted: true });
        const result = collectThreadSummarySegments([image, redacted]);
        expect(result).toEqual({ segments: [], truncated: false, droppedSegments: 0, totalChars: 0 });
    });
});

describe("summary limits", () => {
    it("keeps the most recent messages in order when exceeding the segment limit", () => {
        const segments = Array.from({ length: 5 }, (_, i) => ({
            sender: `@u${i}:example.org`,
            timestamp: i,
            body: `msg ${i}`,
        }));

        const result = limitSummarySegments(segments, { maxSegments: 3 });
        expect(result.segments.map((segment) => segment.body)).toEqual(["msg 2", "msg 3", "msg 4"]);
        expect(result.droppedSegments).toBe(2);
        expect(result.truncated).toBe(true);
    });

    it("keeps the newest messages within the total character budget and preserves order", () => {
        const segments = [
            { sender: "@a:example.org", timestamp: 1, body: "aaaa" },
            { sender: "@a:example.org", timestamp: 2, body: "bbbb" },
            { sender: "@a:example.org", timestamp: 3, body: "cccc" },
        ];

        const result = limitSummarySegments(segments, { maxTotalChars: 9 });
        expect(result.segments.map((segment) => segment.body)).toEqual(["bbbb", "cccc"]);
        expect(result.totalChars).toBe(8);
        expect(result.droppedSegments).toBe(1);

        const partial = limitSummarySegments(segments, { maxTotalChars: 6 });
        expect(partial.segments.map((segment) => segment.body)).toEqual(["cccc"]);
        expect(partial.droppedSegments).toBe(2);
        expect(partial.totalChars).toBe(4);
        expect(partial.truncated).toBe(true);

        // 仅当最新单条消息本身超出预算时才截断该消息
        const singleTooLong = limitSummarySegments([{ sender: "@a:example.org", timestamp: 1, body: "abcdefghij" }], {
            maxTotalChars: 5,
        });
        expect(singleTooLong.segments).toHaveLength(1);
        expect(singleTooLong.segments[0].body).toBe("abcd…");
        expect(singleTooLong.segments[0].body.length).toBeLessThanOrEqual(5);
        expect(singleTooLong.totalChars).toBe(singleTooLong.segments[0].body.length);
        expect(singleTooLong.truncated).toBe(true);
    });

    it("truncates individual messages to the per-message character limit", () => {
        const segments = [{ sender: "@a:example.org", timestamp: 1, body: "abcdefghij" }];
        const result = limitSummarySegments(segments, { maxSegmentChars: 5 });
        expect(result.segments[0].body).toBe("abcd…");
        expect(result.truncated).toBe(true);
    });

    it("aligns default client limits with the server's effective trimming budget", () => {
        expect(MAX_SUMMARY_SEGMENTS).toBe(200);
        expect(MAX_SUMMARY_TOTAL_CHARS).toBe(16_000);
        expect(MAX_SUMMARY_SEGMENT_CHARS).toBeLessThanOrEqual(8_000);
    });
});

describe("collectThreadSummaryInput", () => {
    it("reads root and replies from the existing Room/Thread API without scanning the room timeline", () => {
        const root = makeEvent({ id: "$root", body: "root", ts: 1000 });
        const reply = makeEvent({ id: "$reply", body: "reply", ts: 2000 });
        const thread = { rootEvent: root, events: [reply] };
        const getThread = vi.fn(() => thread);
        const getLiveTimeline = vi.fn();
        const room = {
            getThread,
            getLiveTimeline,
        } as unknown as Room;

        const result = collectThreadSummaryInput(room, root);
        expect(getThread).toHaveBeenCalledWith("$root");
        expect(getLiveTimeline).not.toHaveBeenCalled();
        expect(result.segments.map((segment) => segment.body)).toEqual(["root", "reply"]);
    });

    it("falls back to the current room live timeline and ignores unrelated threads", () => {
        const root = makeEvent({ id: "$root", body: "root", ts: 1000 });
        const reply = makeEvent({ id: "$reply", body: "reply", ts: 2000, threadRootId: "$root" });
        const unrelated = makeEvent({ id: "$other", body: "other", ts: 3000, threadRootId: "$otherRoot" });
        const room = {
            getThread: vi.fn(() => null),
            getLiveTimeline: vi.fn(() => ({ getEvents: () => [root, reply, unrelated] })),
        } as unknown as Room;

        const result = collectThreadSummaryInput(room, root);
        expect(result.segments.map((segment) => segment.body)).toEqual(["root", "reply"]);
    });

    it("drops events that belong to another room when reading a thread", () => {
        const root = makeEvent({ id: "$root", body: "root", ts: 1000, roomId: "!room:example.org" });
        const reply = makeEvent({ id: "$reply", body: "reply", ts: 2000, roomId: "!room:example.org" });
        const foreign = makeEvent({ id: "$foreign", body: "foreign", ts: 3000, roomId: "!other:example.org" });
        const thread = { rootEvent: root, events: [reply, foreign] };
        const room = {
            roomId: "!room:example.org",
            getThread: vi.fn(() => thread),
            getLiveTimeline: vi.fn(),
        } as unknown as Room;

        const result = collectThreadSummaryInput(room, root);
        expect(result.segments.map((segment) => segment.body)).toEqual(["root", "reply"]);
    });

    it("returns no segments when the triggering event belongs to another room", () => {
        const foreignRoot = makeEvent({ id: "$root", body: "root", ts: 1000, roomId: "!other:example.org" });
        const thread = { rootEvent: foreignRoot, events: [] };
        const room = {
            roomId: "!room:example.org",
            getThread: vi.fn(() => thread),
            getLiveTimeline: vi.fn(),
        } as unknown as Room;

        expect(collectThreadSummaryInput(room, foreignRoot)).toEqual({
            segments: [],
            truncated: false,
            droppedSegments: 0,
            totalChars: 0,
        });
    });

    it("filters foreign-room events in the live timeline fallback", () => {
        const root = makeEvent({ id: "$root", body: "root", ts: 1000, roomId: "!room:example.org" });
        const reply = makeEvent({
            id: "$reply",
            body: "reply",
            ts: 2000,
            threadRootId: "$root",
            roomId: "!room:example.org",
        });
        const foreign = makeEvent({
            id: "$foreign",
            body: "foreign",
            ts: 3000,
            threadRootId: "$root",
            roomId: "!other:example.org",
        });
        const room = {
            roomId: "!room:example.org",
            getThread: vi.fn(() => null),
            getLiveTimeline: vi.fn(() => ({ getEvents: () => [root, reply, foreign] })),
        } as unknown as Room;

        const result = collectThreadSummaryInput(room, root);
        expect(result.segments.map((segment) => segment.body)).toEqual(["root", "reply"]);
    });
});

describe("buildSummarizePayload", () => {
    it("builds a thread payload with mapped language and optional title", () => {
        const payload = buildSummarizePayload([{ sender: "@a:example.org", timestamp: 1234, body: "hello" }], {
            language: "zh_CN",
            title: "  Thread title  ",
        });
        expect(payload).toEqual({
            mode: "thread",
            language: "zh-Hans",
            title: "Thread title",
            segments: [{ sender: "@a:example.org", timestamp: 1234, body: "hello" }],
        });

        const withoutTitle = buildSummarizePayload([], { language: "en_EN", title: "   " });
        expect(withoutTitle.title).toBeUndefined();
        expect("title" in withoutTitle).toBe(false);
        expect(withoutTitle.language).toBe("en");
    });
});

describe("normalizeSummarizeResponse", () => {
    it("normalizes valid responses and trims optional metadata", () => {
        expect(
            normalizeSummarizeResponse({
                headline: " Headline ",
                overview: " Overview ",
                key_points: [" one ", "", " two "],
                provider: " provider ",
                model: " model ",
                truncated: false,
            }),
        ).toEqual({
            headline: "Headline",
            overview: "Overview",
            keyPoints: ["one", "two"],
            provider: "provider",
            model: "model",
            truncated: false,
        });
    });

    it.each([
        ["non-object", "nope"],
        ["missing headline", { overview: "o", key_points: [] }],
        ["wrong overview type", { headline: "h", overview: 1, key_points: [] }],
        ["key_points not array", { headline: "h", overview: "o", key_points: "x" }],
        ["non-string key point", { headline: "h", overview: "o", key_points: ["ok", 2] }],
        ["empty content", { headline: " ", overview: "", key_points: ["  "] }],
        ["non-boolean truncated", { headline: "h", overview: "o", key_points: [], truncated: "yes" }],
    ])("rejects invalid responses: %s", (_name, raw) => {
        expect(() => normalizeSummarizeResponse(raw)).toThrowError(AISummarizeError);
        try {
            normalizeSummarizeResponse(raw);
        } catch (error) {
            expect(error).toMatchObject({ kind: "invalid-response" });
        }
    });

    it("caps oversized fields and key point arrays", () => {
        const response = normalizeSummarizeResponse({
            headline: "h".repeat(MAX_SUMMARY_HEADLINE_CHARS + 50),
            overview: "o".repeat(MAX_SUMMARY_OVERVIEW_CHARS + 50),
            key_points: Array.from({ length: MAX_SUMMARY_KEY_POINTS + 10 }, () =>
                "p".repeat(MAX_SUMMARY_KEY_POINT_CHARS + 50),
            ),
            provider: "x".repeat(500),
            model: "y".repeat(500),
            truncated: false,
        });
        expect(response.headline.length).toBeLessThanOrEqual(MAX_SUMMARY_HEADLINE_CHARS);
        expect(response.overview.length).toBeLessThanOrEqual(MAX_SUMMARY_OVERVIEW_CHARS);
        expect(response.keyPoints).toHaveLength(MAX_SUMMARY_KEY_POINTS);
        expect(response.keyPoints.every((point) => point.length <= MAX_SUMMARY_KEY_POINT_CHARS)).toBe(true);
        expect(response.provider?.length).toBeLessThanOrEqual(200);
        expect(response.model?.length).toBeLessThanOrEqual(200);
        expect(response.truncated).toBe(true);
    });

    it("formats a plain-text summary for copying", () => {
        expect(
            formatSummaryAsText({
                headline: "Headline",
                overview: "Overview",
                keyPoints: ["One", "Two"],
                truncated: false,
            }),
        ).toBe("Headline\n\nOverview\n\n- One\n- Two");
    });
});

describe("summarizeSegments", () => {
    const segments = [{ sender: "@alice:example.org", timestamp: 1767000000000, body: "hello" }];

    it("posts the summary request with the authed MatrixClient and normalizes the response", async () => {
        const signal = new AbortController().signal;
        const rawResponse = {
            headline: " Headline ",
            overview: " Overview ",
            key_points: [" Point "],
            provider: " provider ",
            model: " model ",
            truncated: false,
        };
        const authedRequest = vi.fn(async () => rawResponse);
        const client = createMockClient(authedRequest);

        const result = await summarizeSegments(segments, {
            client,
            language: "en_EN",
            title: " Title ",
            signal,
        });

        expect(authedRequest).toHaveBeenCalledWith(
            Method.Post,
            SUMMARIZE_PATH,
            {},
            {
                mode: "thread",
                language: "en",
                title: "Title",
                segments,
            },
            { prefix: ClientPrefix.Unstable, abortSignal: signal },
        );
        expect(result).toEqual({
            headline: "Headline",
            overview: "Overview",
            keyPoints: ["Point"],
            provider: "provider",
            model: "model",
            truncated: false,
        });
    });

    it("refuses to send an empty request", async () => {
        const authedRequest = vi.fn();
        const client = createMockClient(authedRequest);
        await expect(summarizeSegments([], { client })).rejects.toMatchObject({ kind: "empty" });
        expect(authedRequest).not.toHaveBeenCalled();
    });

    it("refuses to send whitespace-only segments after applying limits", async () => {
        const authedRequest = vi.fn();
        const client = createMockClient(authedRequest);
        await expect(
            summarizeSegments([{ sender: "@a:example.org", timestamp: 1, body: "   " }], { client }),
        ).rejects.toMatchObject({
            kind: "empty",
        });
        expect(authedRequest).not.toHaveBeenCalled();
    });

    it("applies per-segment, total and count limits when called directly", async () => {
        const authedRequest = vi.fn(async (..._args: unknown[]) => ({ headline: "h", overview: "o", key_points: [] }));
        const client = createMockClient(authedRequest);
        const oversized = Array.from({ length: MAX_SUMMARY_SEGMENTS + 10 }, (_, index) => ({
            sender: `@u${index}:example.org`,
            timestamp: index,
            body: "x".repeat(MAX_SUMMARY_SEGMENT_CHARS + 200),
        }));

        await summarizeSegments(oversized, { client, language: "en_EN" });

        expect(authedRequest).toHaveBeenCalledTimes(1);
        const payload = authedRequest.mock.calls[0][3] as unknown as {
            segments: Array<{ sender: string; timestamp: number; body: string }>;
        };
        expect(payload.segments.length).toBeLessThanOrEqual(MAX_SUMMARY_SEGMENTS);
        expect(payload.segments.length).toBeGreaterThan(0);
        expect(payload.segments.reduce((total, segment) => total + segment.body.length, 0)).toBeLessThanOrEqual(
            MAX_SUMMARY_TOTAL_CHARS,
        );
        for (const segment of payload.segments) {
            expect(segment.body.length).toBeLessThanOrEqual(MAX_SUMMARY_SEGMENT_CHARS);
        }
    });

    it("truncates a single oversized body when called directly", async () => {
        const authedRequest = vi.fn(async (..._args: unknown[]) => ({ headline: "h", overview: "o", key_points: [] }));
        const client = createMockClient(authedRequest);

        await summarizeSegments(
            [{ sender: "@a:example.org", timestamp: 1, body: "y".repeat(MAX_SUMMARY_TOTAL_CHARS + 5000) }],
            { client, language: "en_EN" },
        );

        const payload = authedRequest.mock.calls[0][3] as unknown as { segments: Array<{ body: string }> };
        expect(payload.segments).toHaveLength(1);
        expect(payload.segments[0].body.length).toBeLessThanOrEqual(MAX_SUMMARY_TOTAL_CHARS);
        expect(payload.segments[0].body.length).toBeLessThanOrEqual(MAX_SUMMARY_SEGMENT_CHARS);
    });

    it.each([
        [400, "bad-request"],
        [401, "unauthorized"],
        [403, "unauthorized"],
        [404, "not-enabled"],
        [413, "too-large"],
        [429, "rate-limited"],
        [500, "upstream"],
        [502, "upstream"],
        [503, "upstream"],
    ])("maps HTTP %i to %s without exposing raw server details", async (status, kind) => {
        const authedRequest = vi.fn(async () => {
            throw new MatrixError({ errcode: "M_UNKNOWN", error: "MODEL_RAW_OUTPUT_LEAK" }, status);
        });
        const client = createMockClient(authedRequest);

        let thrown: unknown;
        try {
            await summarizeSegments(segments, { client });
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toMatchObject({ kind, httpStatus: status });
        const message = getSummaryUserMessage(thrown);
        expect(message).not.toContain("MODEL_RAW_OUTPUT_LEAK");
    });

    it("rejects malformed responses as invalid-response", async () => {
        const authedRequest = vi.fn(async () => ({ headline: "h", overview: "o", key_points: "not-array" }));
        const client = createMockClient(authedRequest);
        await expect(summarizeSegments(segments, { client })).rejects.toMatchObject({ kind: "invalid-response" });
    });

    it("preserves abort errors and honors an already aborted signal", async () => {
        const abortError = new DOMException("Operation aborted", "AbortError");
        const controller = new AbortController();
        controller.abort(abortError);
        const authedRequest = vi.fn(async () => {
            throw abortError;
        });
        const client = createMockClient(authedRequest);

        await expect(summarizeSegments(segments, { client, signal: controller.signal })).rejects.toBe(abortError);
        expect(authedRequest).not.toHaveBeenCalled();

        const resolvedAfterAbort = vi.fn(async () => ({ headline: "h", overview: "o", key_points: [] }));
        const liveController = new AbortController();
        const promise = summarizeSegments(segments, {
            client: createMockClient(resolvedAfterAbort),
            signal: liveController.signal,
        });
        liveController.abort();
        await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    });

    it("maps every error kind to localized text without leaking details", () => {
        const cases: Array<[AISummarizeError["kind"], string]> = [
            ["empty", _t("neboer|summarize|empty_thread")],
            ["not-enabled", _t("neboer|summarize|error_not_enabled")],
            ["unauthorized", _t("neboer|summarize|error_unauthorized")],
            ["bad-request", _t("neboer|summarize|error_bad_request")],
            ["too-large", _t("neboer|summarize|error_too_large")],
            ["rate-limited", _t("neboer|summarize|error_rate_limited")],
            ["upstream", _t("neboer|summarize|error_service_unavailable")],
            ["invalid-response", _t("neboer|summarize|error_invalid_response")],
            ["failed", _t("neboer|summarize|error_unknown")],
        ];

        for (const [kind, expected] of cases) {
            const message = getSummaryUserMessage(new AISummarizeError(kind, "failed", "RAW_MODEL_DETAIL"));
            expect(message).toBe(expected);
            expect(message).not.toContain("RAW_MODEL_DETAIL");
        }
    });
});
