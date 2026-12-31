/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { describe, it, expect } from "vitest";

import {
    buildSearchRoomEventFilter,
    canSubmitSearchFilters,
    createDefaultSearchFilters,
    DEFAULT_SEARCH_FILTERS,
    getActiveSearchFilterCount,
    getSearchErrorMessage,
    getSearchMsgTypeLabelKey,
    hasActiveSearchFilters,
    isInvalidSearchFilterError,
    isSearchDateRangeInverted,
    isValidMatrixUserId,
    parseLocalDateBoundary,
    SEARCH_MSGTYPES,
    type SearchFilters,
} from "./SearchFilters";

function withFilters(patch: Partial<SearchFilters>): SearchFilters {
    return { ...DEFAULT_SEARCH_FILTERS, ...patch };
}

describe("SearchFilters", () => {
    describe("hasActiveSearchFilters / getActiveSearchFilterCount", () => {
        it("treats the default and whitespace-only sender as inactive", () => {
            expect(hasActiveSearchFilters(DEFAULT_SEARCH_FILTERS)).toBe(false);
            expect(hasActiveSearchFilters(withFilters({ sender: "   " }))).toBe(false);
            expect(getActiveSearchFilterCount(DEFAULT_SEARCH_FILTERS)).toBe(0);
        });

        it("counts each active filter criterion", () => {
            expect(getActiveSearchFilterCount(withFilters({ sender: " @alice:server " }))).toBe(1);
            expect(getActiveSearchFilterCount(withFilters({ msgtypes: ["m.text", "m.image"] }))).toBe(2);
            expect(getActiveSearchFilterCount(withFilters({ dateFrom: "2024-05-01" }))).toBe(1);
            expect(getActiveSearchFilterCount(withFilters({ dateTo: "2024-05-31" }))).toBe(1);
            expect(
                getActiveSearchFilterCount(
                    withFilters({
                        sender: "@alice:server",
                        msgtypes: ["m.file"],
                        dateFrom: "2024-05-01",
                        dateTo: "2024-05-31",
                    }),
                ),
            ).toBe(4);
            expect(hasActiveSearchFilters(withFilters({ msgtypes: ["m.file"] }))).toBe(true);
        });
    });

    describe("defaults", () => {
        it("freezes the shared default msgtypes array and creates fresh defaults via factory", () => {
            expect(Object.isFrozen(DEFAULT_SEARCH_FILTERS.msgtypes)).toBe(true);
            const a = createDefaultSearchFilters();
            const b = createDefaultSearchFilters();
            expect(a).toEqual(DEFAULT_SEARCH_FILTERS);
            expect(a.msgtypes).not.toBe(b.msgtypes);
            expect(a.msgtypes).not.toBe(DEFAULT_SEARCH_FILTERS.msgtypes);
        });
    });

    describe("parseLocalDateBoundary", () => {
        it("returns inclusive local day boundaries without relying on getHours", () => {
            const from = parseLocalDateBoundary("2024-05-10", false);
            const to = parseLocalDateBoundary("2024-05-10", true);
            expect(from).toBe(new Date(2024, 4, 10, 0, 0, 0, 0).getTime());
            expect(to).toBe(new Date(2024, 4, 11, 0, 0, 0, 0).getTime() - 1);
        });

        it("parses years 0-99 literally instead of mapping to 1900+", () => {
            const expectedStart = new Date(0);
            expectedStart.setHours(0, 0, 0, 0);
            expectedStart.setFullYear(99, 0, 2);
            const expectedNextDay = new Date(expectedStart.getTime());
            expectedNextDay.setDate(expectedNextDay.getDate() + 1);
            expectedNextDay.setHours(0, 0, 0, 0);

            expect(parseLocalDateBoundary("0099-01-02", false)).toBe(expectedStart.getTime());
            expect(parseLocalDateBoundary("0099-01-02", true)).toBe(expectedNextDay.getTime() - 1);
        });

        it.each([null, "", "not-a-date", "2024-02-30", "2024-13-01"])("returns null for invalid input %s", (value) => {
            expect(parseLocalDateBoundary(value, false)).toBeNull();
            expect(parseLocalDateBoundary(value, true)).toBeNull();
        });
    });

    describe("validation helpers", () => {
        it("validates Matrix user IDs including whitespace and length limits", () => {
            expect(isValidMatrixUserId("@alice:example.org")).toBe(true);
            expect(isValidMatrixUserId("@alice:example.org:8448")).toBe(true);
            expect(isValidMatrixUserId("@alice:[::1]")).toBe(true);
            expect(isValidMatrixUserId("@alice:[::1]:8448")).toBe(true);
            // 调用方负责 trim；函数本身直接拒绝首尾/内部空白
            expect(isValidMatrixUserId("  @alice:example.org  ")).toBe(false);
            expect(isValidMatrixUserId("@al ice:example.org")).toBe(false);
            expect(isValidMatrixUserId("@alice:exa mple.org")).toBe(false);
            expect(isValidMatrixUserId("@alice")).toBe(false);
            expect(isValidMatrixUserId("alice:example.org")).toBe(false);
            expect(isValidMatrixUserId("@:example.org")).toBe(false);
            expect(isValidMatrixUserId("@alice:")).toBe(false);
            expect(isValidMatrixUserId("@alice:example.org:abc")).toBe(false);
            expect(isValidMatrixUserId("@alice:example.org:65536")).toBe(false);
            expect(isValidMatrixUserId("@alice:[::1")).toBe(false);
            // 255 字节上限（含 @ 与 :server）
            expect(isValidMatrixUserId(`@${"a".repeat(252)}:b`)).toBe(true);
            expect(isValidMatrixUserId(`@${"a".repeat(253)}:b`)).toBe(false);
            expect(isValidMatrixUserId(`@${"é".repeat(126)}:b`)).toBe(true);
            expect(isValidMatrixUserId(`@${"é".repeat(127)}:b`)).toBe(false);
        });

        it("detects inverted date ranges and blocks submission", () => {
            expect(isSearchDateRangeInverted(withFilters({ dateFrom: "2024-05-10", dateTo: "2024-05-01" }))).toBe(true);
            expect(isSearchDateRangeInverted(withFilters({ dateFrom: "2024-05-10", dateTo: "2024-05-10" }))).toBe(
                false,
            );
            expect(canSubmitSearchFilters(withFilters({ dateFrom: "2024-05-10", dateTo: "2024-05-01" }))).toBe(false);
            expect(canSubmitSearchFilters(withFilters({ sender: "@alice" }))).toBe(false);
            expect(canSubmitSearchFilters(withFilters({ sender: "@alice:example.org" }))).toBe(true);
            expect(canSubmitSearchFilters(withFilters({ sender: "  @alice:example.org  " }))).toBe(true);
            expect(canSubmitSearchFilters(withFilters({ sender: "@al ice:example.org" }))).toBe(false);
        });
    });

    describe("buildSearchRoomEventFilter", () => {
        it("builds the minimal filter with limit only", () => {
            expect(buildSearchRoomEventFilter(DEFAULT_SEARCH_FILTERS, { limit: 10 })).toEqual({ limit: 10 });
        });

        it("adds rooms for room-scoped searches", () => {
            expect(buildSearchRoomEventFilter(DEFAULT_SEARCH_FILTERS, { roomId: "!room:server", limit: 10 })).toEqual({
                limit: 10,
                rooms: ["!room:server"],
            });
        });

        it("serializes sender, msgtypes and date range", () => {
            const filter = buildSearchRoomEventFilter(
                {
                    sender: "  @alice:example.org  ",
                    msgtypes: ["m.video", "m.text", "m.text"],
                    dateFrom: "2024-05-10",
                    dateTo: "2024-05-12",
                },
                { roomId: "!room:server", limit: 10 },
            );

            expect(filter).toEqual({
                limit: 10,
                rooms: ["!room:server"],
                sender: "@alice:example.org",
                msgtypes: ["m.text", "m.video"],
                origin_server_ts: {
                    from: new Date(2024, 4, 10, 0, 0, 0, 0).getTime(),
                    to: new Date(2024, 4, 13, 0, 0, 0, 0).getTime() - 1,
                },
            });
        });

        it("emits only the specified date boundary", () => {
            const fromOnly = buildSearchRoomEventFilter(withFilters({ dateFrom: "2024-05-10" }), { limit: 10 });
            expect(fromOnly.origin_server_ts).toEqual({ from: new Date(2024, 4, 10, 0, 0, 0, 0).getTime() });

            const toOnly = buildSearchRoomEventFilter(withFilters({ dateTo: "2024-05-10" }), { limit: 10 });
            expect(toOnly.origin_server_ts).toEqual({ to: new Date(2024, 4, 11, 0, 0, 0, 0).getTime() - 1 });
        });

        it("ignores blank sender and invalid dates", () => {
            const filter = buildSearchRoomEventFilter(
                withFilters({ sender: "   ", dateFrom: "2024-02-30", dateTo: "bogus" }),
                { limit: 10 },
            );
            expect(filter).toEqual({ limit: 10 });
        });

        it("never emits an inverted date range", () => {
            const filter = buildSearchRoomEventFilter(withFilters({ dateFrom: "2024-05-10", dateTo: "2024-05-01" }), {
                limit: 10,
            });
            expect(filter).toEqual({ limit: 10 });
        });

        it("orders msgtypes deterministically by the UI order", () => {
            const filter = buildSearchRoomEventFilter(
                withFilters({ msgtypes: ["m.video", "m.audio", "m.file", "m.image", "m.text"] }),
                { limit: 10 },
            );
            expect(filter.msgtypes).toEqual([...SEARCH_MSGTYPES]);
        });
    });

    describe("getSearchMsgTypeLabelKey", () => {
        it.each([
            ["m.text", "room|search|filter_msgtype_text"],
            ["m.image", "room|search|filter_msgtype_image"],
            ["m.file", "room|search|filter_msgtype_file"],
            ["m.audio", "room|search|filter_msgtype_audio"],
            ["m.video", "room|search|filter_msgtype_video"],
        ] as const)("maps %s to %s", (msgtype, key) => {
            expect(getSearchMsgTypeLabelKey(msgtype)).toBe(key);
        });
    });

    describe("error helpers", () => {
        it("detects only filter-related M_INVALID_PARAM errors", () => {
            // 真正的筛选校验错误（Conduit 精确文案与常见字段访问措辞）
            expect(isInvalidSearchFilterError({ errcode: "M_INVALID_PARAM", message: "Invalid filter" })).toBe(true);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Invalid filter: expected a JSON object.",
                }),
            ).toBe(true);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Invalid sender filter: expected a Matrix user ID string.",
                }),
            ).toBe(true);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Invalid msgtypes filter: expected an array of non-empty message type strings.",
                }),
            ).toBe(true);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message:
                        "Invalid origin_server_ts filter: expected an object with optional non-negative integer 'from' and 'to'.",
                }),
            ).toBe(true);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Invalid origin_server_ts filter: 'from' must be less than or equal to 'to'.",
                }),
            ).toBe(true);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Invalid rooms filter: expected an array of Matrix room IDs.",
                }),
            ).toBe(true);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Invalid parameter: filter.sender is not a valid user ID",
                }),
            ).toBe(true);
            expect(
                isInvalidSearchFilterError({
                    data: { errcode: "M_INVALID_PARAM", error: "Invalid msgtypes value" },
                }),
            ).toBe(true);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Invalid origin_server_ts range",
                }),
            ).toBe(true);

            // 非筛选原因的 M_INVALID_PARAM 不应被误报为筛选条件无效
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Search scan limit exceeded; narrow the query or room filter.",
                }),
            ).toBe(false);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Invalid or expired next_batch token.",
                }),
            ).toBe(false);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Invalid parameter: next_batch has expired",
                }),
            ).toBe(false);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Search term is too long.",
                }),
            ).toBe(false);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Search term has too many tokens.",
                }),
            ).toBe(false);
            expect(
                isInvalidSearchFilterError({
                    errcode: "M_INVALID_PARAM",
                    message: "Search request body must be canonical JSON when a filter is provided.",
                }),
            ).toBe(false);
            expect(isInvalidSearchFilterError({ errcode: "M_INVALID_PARAM" })).toBe(false);
            expect(isInvalidSearchFilterError({ errcode: "M_FORBIDDEN", message: "Invalid filter" })).toBe(false);
            expect(isInvalidSearchFilterError(new Error("boom"))).toBe(false);
            expect(isInvalidSearchFilterError(null)).toBe(false);
            expect(isInvalidSearchFilterError("M_INVALID_PARAM")).toBe(false);
        });

        it("returns the friendly message for filter errors and the original message otherwise", () => {
            const invalidMessage = "Invalid filter";
            expect(
                getSearchErrorMessage({ errcode: "M_INVALID_PARAM", message: "Invalid filter" }, invalidMessage),
            ).toBe(invalidMessage);
            expect(
                getSearchErrorMessage(
                    { errcode: "M_INVALID_PARAM", message: "Invalid parameter: next_batch has expired" },
                    invalidMessage,
                ),
            ).toBe("Invalid parameter: next_batch has expired");
            expect(
                getSearchErrorMessage(
                    { data: { errcode: "M_INVALID_PARAM", error: "Invalid parameter: next_batch has expired" } },
                    invalidMessage,
                ),
            ).toBe("Invalid parameter: next_batch has expired");
            expect(
                getSearchErrorMessage(
                    {
                        errcode: "M_INVALID_PARAM",
                        message: "Search scan limit exceeded; narrow the query or room filter.",
                    },
                    invalidMessage,
                ),
            ).toBe("Search scan limit exceeded; narrow the query or room filter.");
            expect(getSearchErrorMessage(new Error("Some error"), invalidMessage)).toBe("Some error");
            expect(getSearchErrorMessage("Some error", invalidMessage)).toBe("Some error");
            expect(getSearchErrorMessage({ message: "Other" }, invalidMessage)).toBe("Other");
        });
    });
});
