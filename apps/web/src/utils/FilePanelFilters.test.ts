/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { describe, it, expect, vi } from "vitest";
import { EventType, MatrixEvent } from "matrix-js-sdk/src/matrix";

import {
    DEFAULT_FILE_PANEL_FILTERS,
    countUnsearchableFileEvents,
    filterFileEvents,
    getFileEventInfo,
    getFilePanelFilterStatus,
    getFileSenderOptions,
    hasActiveFileFilters,
    matchesFileFilters,
    normalizeFileQuery,
    parseLocalDateBoundary,
    type FilePanelFilterState,
} from "./FilePanelFilters";

function makeEvent({
    msgtype = "m.file",
    body = "report.pdf",
    filename,
    sender = "@alice:server",
    ts = new Date(2024, 4, 10, 12, 0, 0).getTime(),
    type = EventType.RoomMessage,
    content,
}: {
    msgtype?: string;
    body?: string;
    filename?: string;
    sender?: string;
    ts?: number;
    type?: string;
    content?: Record<string, unknown>;
} = {}): MatrixEvent {
    return new MatrixEvent({
        event_id: `$${Math.random()}`,
        type,
        room_id: "!room:server",
        sender,
        origin_server_ts: ts,
        content: content ?? {
            msgtype,
            body,
            url: "mxc://server/file",
            ...(filename !== undefined ? { filename } : {}),
        },
    });
}

function withFilters(patch: Partial<FilePanelFilterState>): FilePanelFilterState {
    return { ...DEFAULT_FILE_PANEL_FILTERS, ...patch };
}

describe("FilePanelFilters", () => {
    describe("normalizeFileQuery", () => {
        it("trims and lowercases the query", () => {
            expect(normalizeFileQuery("  Report.PDF  ")).toBe("report.pdf");
            expect(normalizeFileQuery("   ")).toBe("");
        });
    });

    describe("hasActiveFileFilters", () => {
        it("treats the default and whitespace-only queries as inactive", () => {
            expect(hasActiveFileFilters(DEFAULT_FILE_PANEL_FILTERS)).toBe(false);
            expect(hasActiveFileFilters(withFilters({ query: "   " }))).toBe(false);
        });

        it.each([
            { query: "report" },
            { category: "image" as const },
            { senderId: "@alice:server" },
            { fromDate: "2024-05-01" },
            { toDate: "2024-05-31" },
        ])("treats %o as active", (patch) => {
            expect(hasActiveFileFilters(withFilters(patch))).toBe(true);
        });
    });

    describe("parseLocalDateBoundary", () => {
        it("returns inclusive local day boundaries", () => {
            const from = parseLocalDateBoundary("2024-05-10", false);
            const to = parseLocalDateBoundary("2024-05-10", true);
            expect(from).toBe(new Date(2024, 4, 10, 0, 0, 0, 0).getTime());
            expect(to).toBe(new Date(2024, 4, 11, 0, 0, 0, 0).getTime() - 1);
        });

        it.each([null, "", "not-a-date", "2024-02-30", "2024-13-01"])("returns null for invalid input %s", (value) => {
            expect(parseLocalDateBoundary(value, false)).toBeNull();
        });
    });

    describe("getFileEventInfo", () => {
        it.each([
            ["m.file", "file"],
            ["m.image", "image"],
            ["m.video", "video"],
            ["m.audio", "audio"],
        ] as const)("maps %s to the %s category", (msgtype, category) => {
            const info = getFileEventInfo(makeEvent({ msgtype, body: "sample.bin" }));
            expect(info).toMatchObject({
                category,
                filename: "sample.bin",
                availability: "available",
                searchableByName: true,
                senderId: "@alice:server",
            });
        });

        it("prefers filename over body when the file has a caption", () => {
            const info = getFileEventInfo(makeEvent({ msgtype: "m.image", body: "a caption", filename: "photo.png" }));
            expect(info.filename).toBe("photo.png");
            expect(info.category).toBe("image");
        });

        it("does not treat non-file messages as searchable files", () => {
            const info = getFileEventInfo(makeEvent({ msgtype: "m.text", body: "hello.pdf" }));
            expect(info).toMatchObject({ category: null, filename: null, searchableByName: false });
        });

        it("does not expose ciphertext or filenames for undecrypted encrypted events", () => {
            const event = makeEvent({
                type: EventType.RoomMessageEncrypted,
                content: {
                    algorithm: "m.megolm.v1.aes-sha2",
                    ciphertext: "report.pdf",
                    body: "report.pdf",
                    msgtype: "m.file",
                },
            });
            const info = getFileEventInfo(event);
            expect(info).toMatchObject({
                category: null,
                filename: null,
                availability: "undecrypted",
                searchableByName: false,
            });
        });

        it("reports decrypting and failed events as unavailable", () => {
            const event = makeEvent({ type: EventType.RoomMessageEncrypted, content: { ciphertext: "secret" } });

            vi.spyOn(event, "isBeingDecrypted").mockReturnValue(true);
            expect(getFileEventInfo(event).availability).toBe("decrypting");
            vi.restoreAllMocks();

            vi.spyOn(event, "isDecryptionFailure").mockReturnValue(true);
            expect(getFileEventInfo(event)).toMatchObject({
                availability: "failed",
                filename: null,
                searchableByName: false,
            });
        });

        it("treats an encrypted event with clear content as available", () => {
            const event = makeEvent({ body: "decrypted.pdf" });
            vi.spyOn(event, "isEncrypted").mockReturnValue(true);
            vi.spyOn(event, "getClearContent").mockReturnValue(event.getContent());

            expect(getFileEventInfo(event)).toMatchObject({
                availability: "available",
                filename: "decrypted.pdf",
                searchableByName: true,
            });
        });

        it("marks a file without a usable name as not searchable by name", () => {
            const info = getFileEventInfo(makeEvent({ msgtype: "m.file", body: "   " }));
            expect(info.category).toBe("file");
            expect(info.filename).toBeNull();
            expect(info.searchableByName).toBe(false);
        });
    });

    describe("matchesFileFilters", () => {
        const report = makeEvent({ body: "Report.PDF", sender: "@alice:server" });
        const image = makeEvent({ msgtype: "m.image", body: "holiday.png", sender: "@bob:server" });
        const song = makeEvent({
            msgtype: "m.audio",
            body: "song.mp3",
            sender: "@alice:server",
            ts: new Date(2024, 4, 20, 12, 0, 0).getTime(),
        });

        it("keeps every event when no filters are active", () => {
            const encrypted = makeEvent({ type: EventType.RoomMessageEncrypted, content: { ciphertext: "x" } });
            expect(matchesFileFilters(encrypted, DEFAULT_FILE_PANEL_FILTERS)).toBe(true);
        });

        it("matches file names case-insensitively after trimming", () => {
            const filters = withFilters({ query: "  report.pdf " });
            expect(matchesFileFilters(report, filters)).toBe(true);
            expect(matchesFileFilters(image, filters)).toBe(false);
        });

        it("never matches undecrypted or failed events by file name", () => {
            const encrypted = makeEvent({
                type: EventType.RoomMessageEncrypted,
                content: { body: "report.pdf", msgtype: "m.file" },
            });
            expect(matchesFileFilters(encrypted, withFilters({ query: "report" }))).toBe(false);
            expect(matchesFileFilters(encrypted, withFilters({ category: "file" }))).toBe(false);
            // 没有名称/类型筛选时，未解密项仍可被发送者等可见条件筛选保留。
            expect(matchesFileFilters(encrypted, withFilters({ senderId: "@alice:server" }))).toBe(true);
        });

        it("filters by file category", () => {
            const filters = withFilters({ category: "image" });
            expect(matchesFileFilters(image, filters)).toBe(true);
            expect(matchesFileFilters(report, filters)).toBe(false);
            expect(matchesFileFilters(song, filters)).toBe(false);
        });

        it("filters by sender", () => {
            const filters = withFilters({ senderId: "@alice:server" });
            expect(matchesFileFilters(report, filters)).toBe(true);
            expect(matchesFileFilters(song, filters)).toBe(true);
            expect(matchesFileFilters(image, filters)).toBe(false);
        });

        it("filters by inclusive local date range", () => {
            const from = new Date(2024, 4, 10, 0, 0, 0, 0).getTime();
            const to = new Date(2024, 4, 10, 23, 59, 59, 999).getTime();
            const atStart = makeEvent({ body: "start.pdf", ts: from });
            const atEnd = makeEvent({ body: "end.pdf", ts: to });
            const before = makeEvent({ body: "before.pdf", ts: from - 1 });
            const after = makeEvent({ body: "after.pdf", ts: to + 1 });
            const filters = withFilters({ fromDate: "2024-05-10", toDate: "2024-05-10" });

            expect(matchesFileFilters(atStart, filters)).toBe(true);
            expect(matchesFileFilters(atEnd, filters)).toBe(true);
            expect(matchesFileFilters(before, filters)).toBe(false);
            expect(matchesFileFilters(after, filters)).toBe(false);
        });

        it("combines search, category, sender and date filters", () => {
            const filters = withFilters({
                query: "song",
                category: "audio",
                senderId: "@alice:server",
                fromDate: "2024-05-15",
                toDate: "2024-05-25",
            });
            expect(matchesFileFilters(song, filters)).toBe(true);
            expect(matchesFileFilters(report, filters)).toBe(false);
            expect(matchesFileFilters(image, filters)).toBe(false);
        });

        it("returns no results when combined filters match nothing", () => {
            const filters = withFilters({ query: "report", category: "audio" });
            expect(filterFileEvents([report, image, song], filters)).toEqual([]);
        });

        it("preserves event order when filtering", () => {
            const filters = withFilters({ senderId: "@alice:server" });
            expect(filterFileEvents([report, image, song], filters)).toEqual([report, song]);
        });
    });

    describe("getFileSenderOptions", () => {
        it("deduplicates senders and uses visible display names", () => {
            const alice = makeEvent({ sender: "@alice:server", body: "a.pdf" });
            alice.sender = { name: "Alice" } as MatrixEvent["sender"];
            const bob = makeEvent({ sender: "@bob:server", body: "b.pdf" });
            bob.sender = { name: "Bob" } as MatrixEvent["sender"];
            const aliceAgain = makeEvent({ sender: "@alice:server", body: "c.pdf" });

            expect(getFileSenderOptions([bob, alice, aliceAgain])).toEqual([
                { userId: "@alice:server", label: "Alice" },
                { userId: "@bob:server", label: "Bob" },
            ]);
        });

        it("falls back to the user id when no display name is available", () => {
            const event = makeEvent({ sender: "@carol:server" });
            expect(getFileSenderOptions([event])).toEqual([{ userId: "@carol:server", label: "@carol:server" }]);
        });
    });

    describe("countUnsearchableFileEvents", () => {
        it("counts undecrypted, failed and nameless file events only", () => {
            const available = makeEvent({ body: "ok.pdf" });
            const text = makeEvent({ msgtype: "m.text", body: "not a file" });
            const encrypted = makeEvent({ type: EventType.RoomMessageEncrypted, content: { ciphertext: "x" } });
            const nameless = makeEvent({ msgtype: "m.file", body: "   " });

            expect(countUnsearchableFileEvents([available, text, encrypted, nameless])).toBe(2);
        });
    });

    describe("getFilePanelFilterStatus", () => {
        const base = {
            filters: DEFAULT_FILE_PANEL_FILTERS,
            loadedCount: 0,
            unsearchableCount: 0,
            canBackPaginate: false,
            backPaginating: false,
            timelineLoading: false,
        };

        it("hides the filter bar when nothing is loaded and no filter is active", () => {
            expect(getFilePanelFilterStatus(base)).toMatchObject({
                showFilterBar: false,
                showResultCount: false,
                loadingState: null,
            });
        });

        it("shows the filter bar and count once files are loaded", () => {
            expect(getFilePanelFilterStatus({ ...base, loadedCount: 3 })).toMatchObject({
                showFilterBar: true,
                showResultCount: true,
                resultCountFiltered: false,
            });
        });

        it("reports loading states", () => {
            expect(getFilePanelFilterStatus({ ...base, loadedCount: 2, timelineLoading: true }).loadingState).toBe(
                "files",
            );
            expect(getFilePanelFilterStatus({ ...base, loadedCount: 2, backPaginating: true }).loadingState).toBe(
                "older_files",
            );
        });

        it("shows the loaded-only warning only for filtered results with more history to load", () => {
            const filters = withFilters({ query: "report" });
            expect(
                getFilePanelFilterStatus({
                    ...base,
                    filters,
                    loadedCount: 2,
                    canBackPaginate: true,
                }).showLoadedOnlyHint,
            ).toBe(true);
            expect(
                getFilePanelFilterStatus({
                    ...base,
                    filters,
                    loadedCount: 2,
                    canBackPaginate: true,
                    backPaginating: true,
                }).showLoadedOnlyHint,
            ).toBe(false);
            expect(
                getFilePanelFilterStatus({ ...base, loadedCount: 2, canBackPaginate: true }).showLoadedOnlyHint,
            ).toBe(false);
        });

        it("hints that older files may exist when unfiltered pagination is incomplete", () => {
            expect(getFilePanelFilterStatus({ ...base, loadedCount: 2, canBackPaginate: true }).showMoreFilesHint).toBe(
                true,
            );
            expect(
                getFilePanelFilterStatus({
                    ...base,
                    loadedCount: 2,
                    canBackPaginate: true,
                    backPaginating: true,
                }).showMoreFilesHint,
            ).toBe(false);
            expect(
                getFilePanelFilterStatus({
                    ...base,
                    filters: withFilters({ query: "report" }),
                    loadedCount: 2,
                    canBackPaginate: true,
                }).showMoreFilesHint,
            ).toBe(false);
        });

        it("reports an incomplete local index", () => {
            expect(
                getFilePanelFilterStatus({ ...base, loadedCount: 2, indexIncomplete: true }).showIndexIncompleteHint,
            ).toBe(true);
            expect(getFilePanelFilterStatus({ ...base, loadedCount: 2 }).showIndexIncompleteHint).toBe(false);
        });

        it("shows the unsearchable note whenever unsearchable files are loaded", () => {
            expect(
                getFilePanelFilterStatus({
                    ...base,
                    filters: withFilters({ query: "report" }),
                    loadedCount: 2,
                    unsearchableCount: 1,
                }).showUnsearchableHint,
            ).toBe(true);
            expect(
                getFilePanelFilterStatus({ ...base, loadedCount: 2, unsearchableCount: 1 }).showUnsearchableHint,
            ).toBe(true);
            expect(
                getFilePanelFilterStatus({ ...base, loadedCount: 2, unsearchableCount: 0 }).showUnsearchableHint,
            ).toBe(false);
        });
    });
});
