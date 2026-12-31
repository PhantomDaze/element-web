/*
Copyright 2025 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { type IResultRoomEvents, SearchOrderBy } from "matrix-js-sdk/src/matrix";
import { createTestClient } from "test-utils";

import eventSearch, { searchPagination } from "./Searching";
import EventIndexPeg from "./indexing/EventIndexPeg";
import { type SearchFilters } from "./utils/SearchFilters";

describe("Searching", () => {
    const mockClient = createTestClient();

    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe("localSearch", () => {
        it("removes state_key: null from search results", async () => {
            // Mock search results from Seshat that include state_key: null
            const mockSearchResults: IResultRoomEvents = {
                count: 2,
                results: [
                    {
                        rank: 1,
                        result: {
                            event_id: "$event1",
                            room_id: "!room:example.org",
                            sender: "@user:example.org",
                            type: "m.room.message",
                            origin_server_ts: 1234567890,
                            content: { body: "test message 1", msgtype: "m.text" },
                            // Seshat incorrectly includes state_key: null for non-state events
                            state_key: null,
                        } as any,
                        context: {
                            events_before: [
                                {
                                    event_id: "$before1",
                                    room_id: "!room:example.org",
                                    sender: "@user:example.org",
                                    type: "m.room.message",
                                    origin_server_ts: 1234567889,
                                    content: { body: "before message", msgtype: "m.text" },
                                    state_key: null,
                                } as any,
                            ],
                            events_after: [
                                {
                                    event_id: "$after1",
                                    room_id: "!room:example.org",
                                    sender: "@user:example.org",
                                    type: "m.room.message",
                                    origin_server_ts: 1234567891,
                                    content: { body: "after message", msgtype: "m.text" },
                                    state_key: null,
                                } as any,
                            ],
                            profile_info: {},
                        },
                    },
                    {
                        rank: 2,
                        result: {
                            event_id: "$event2",
                            room_id: "!room:example.org",
                            sender: "@user:example.org",
                            type: "m.room.message",
                            origin_server_ts: 1234567880,
                            content: { body: "test message 2", msgtype: "m.text" },
                            state_key: null,
                        } as any,
                        context: {
                            events_before: [],
                            events_after: [],
                            profile_info: {},
                        },
                    },
                ],
                highlights: ["test"],
            };

            // Mock EventIndex.search to return results with state_key: null
            const mockEventIndex = {
                search: vi.fn().mockResolvedValue(mockSearchResults),
            };
            vi.spyOn(EventIndexPeg, "get").mockReturnValue(mockEventIndex as any);

            // Mock crypto to indicate room is encrypted
            vi.spyOn(mockClient, "getCrypto").mockReturnValue({
                isEncryptionEnabledInRoom: vi.fn().mockResolvedValue(true),
            } as any);

            // Perform search in an encrypted room
            const roomId = "!room:example.org";
            await eventSearch(mockClient, "test", roomId);

            // Verify that state_key: null was removed from the search arguments passed to search
            expect(mockEventIndex.search).toHaveBeenCalled();

            // Get the mock search results that were passed to processRoomEventsSearch
            // The state_key should have been deleted from the original results object
            const mainEventResult = mockSearchResults.results![0].result as unknown as Record<string, unknown>;
            expect(mainEventResult.state_key).toBeUndefined();

            const beforeEvent = mockSearchResults.results![0].context!.events_before![0] as unknown as Record<
                string,
                unknown
            >;
            expect(beforeEvent.state_key).toBeUndefined();

            const afterEvent = mockSearchResults.results![0].context!.events_after![0] as unknown as Record<
                string,
                unknown
            >;
            expect(afterEvent.state_key).toBeUndefined();

            const secondResult = mockSearchResults.results![1].result as unknown as Record<string, unknown>;
            expect(secondResult.state_key).toBeUndefined();
        });

        it("does not modify events without state_key: null", async () => {
            const mockSearchResults: IResultRoomEvents = {
                count: 1,
                results: [
                    {
                        rank: 1,
                        result: {
                            event_id: "$event1",
                            room_id: "!room:example.org",
                            sender: "@user:example.org",
                            type: "m.room.message",
                            origin_server_ts: 1234567890,
                            content: { body: "test message", msgtype: "m.text" },
                            // No state_key property at all (correct behavior)
                        } as any,
                        context: {
                            events_before: [],
                            events_after: [],
                            profile_info: {},
                        },
                    },
                ],
                highlights: ["test"],
            };

            const mockEventIndex = {
                search: vi.fn().mockResolvedValue(mockSearchResults),
            };
            vi.spyOn(EventIndexPeg, "get").mockReturnValue(mockEventIndex as any);

            vi.spyOn(mockClient, "getCrypto").mockReturnValue({
                isEncryptionEnabledInRoom: vi.fn().mockResolvedValue(true),
            } as any);

            const roomId = "!room:example.org";
            await eventSearch(mockClient, "test", roomId);

            // Verify state_key is still undefined (not accidentally set to something)
            const eventResult = mockSearchResults.results![0].result as unknown as Record<string, unknown>;
            expect("state_key" in eventResult).toBe(false);
        });

        it("handles missing context fields and empty result sets", async () => {
            const mockSearchResults: IResultRoomEvents = {
                count: 3,
                results: [
                    {
                        rank: 1,
                        result: {
                            event_id: "$event1",
                            room_id: "!room:example.org",
                            sender: "@user:example.org",
                            type: "m.room.message",
                            origin_server_ts: 1234567890,
                            content: { body: "test message", msgtype: "m.text" },
                            state_key: null,
                        } as any,
                        context: {
                            events_before: [{ event_id: "$before1", state_key: "not-null" } as any],
                            events_after: [{ event_id: "$after1", state_key: "not-null" } as any],
                            profile_info: {},
                        },
                    },
                    {
                        rank: 2,
                        result: {
                            event_id: "$event2",
                            room_id: "!room:example.org",
                            sender: "@user:example.org",
                            type: "m.room.message",
                            origin_server_ts: 1234567891,
                            content: { body: "test message 2", msgtype: "m.text" },
                            state_key: null,
                        } as any,
                        context: {
                            profile_info: {},
                        } as any,
                    },
                    {
                        rank: 3,
                        result: {
                            event_id: "$event3",
                            room_id: "!room:example.org",
                            sender: "@user:example.org",
                            type: "m.room.message",
                            origin_server_ts: 1234567892,
                            content: { body: "test message 3", msgtype: "m.text" },
                            state_key: null,
                        } as any,
                        context: undefined as any,
                    },
                ],
                highlights: ["test"],
            };

            const mockEventIndex = {
                search: vi
                    .fn()
                    .mockResolvedValueOnce(mockSearchResults)
                    .mockResolvedValueOnce({ count: 0, highlights: ["test"] } as IResultRoomEvents),
            };
            vi.spyOn(EventIndexPeg, "get").mockReturnValue(mockEventIndex as any);

            vi.spyOn(mockClient, "getCrypto").mockReturnValue({
                isEncryptionEnabledInRoom: vi.fn().mockResolvedValue(true),
            } as any);

            const roomId = "!room:example.org";
            await eventSearch(mockClient, "test", roomId);
            await eventSearch(mockClient, "test", roomId);

            const firstMainEvent = mockSearchResults.results![0].result as unknown as Record<string, unknown>;
            expect(firstMainEvent.state_key).toBeUndefined();

            const beforeEvent = mockSearchResults.results![0].context!.events_before![0] as unknown as Record<
                string,
                unknown
            >;
            expect(beforeEvent.state_key).toBe("not-null");

            const afterEvent = mockSearchResults.results![0].context!.events_after![0] as unknown as Record<
                string,
                unknown
            >;
            expect(afterEvent.state_key).toBe("not-null");

            const secondMainEvent = mockSearchResults.results![1].result as unknown as Record<string, unknown>;
            expect(secondMainEvent.state_key).toBeUndefined();

            const thirdMainEvent = mockSearchResults.results![2].result as unknown as Record<string, unknown>;
            expect(thirdMainEvent.state_key).toBeUndefined();
        });
    });

    describe("server-side search filters", () => {
        const filters: SearchFilters = {
            sender: "@alice:example.org",
            msgtypes: ["m.image", "m.text"],
            dateFrom: "2024-05-10",
            dateTo: "2024-05-12",
        };

        const expectedFilter = {
            limit: 10,
            rooms: ["!room:server"],
            sender: "@alice:example.org",
            msgtypes: ["m.text", "m.image"],
            origin_server_ts: {
                from: new Date(2024, 4, 10, 0, 0, 0, 0).getTime(),
                to: new Date(2024, 4, 13, 0, 0, 0, 0).getTime() - 1,
            },
        };

        function mockSearchResponse(nextBatch?: string) {
            return {
                search_categories: {
                    room_events: {
                        count: 1,
                        results: [],
                        highlights: ["hello"],
                        ...(nextBatch ? { next_batch: nextBatch } : {}),
                    },
                },
            };
        }

        beforeEach(() => {
            vi.spyOn(EventIndexPeg, "get").mockReturnValue(null);
        });

        it("sends sender, msgtypes, date range and room in the search filter", async () => {
            const client = createTestClient();
            vi.mocked(client.search).mockResolvedValue(mockSearchResponse("cursor-1"));
            vi.mocked(client.processRoomEventsSearch).mockImplementation((searchResults, response) => {
                searchResults.next_batch = response.search_categories.room_events.next_batch;
                searchResults.count = response.search_categories.room_events.count;
                return searchResults as any;
            });

            const results = await eventSearch(client, "hello", "!room:server", undefined, filters);

            expect(client.search).toHaveBeenCalledTimes(1);
            expect(client.search).toHaveBeenCalledWith(
                {
                    body: {
                        search_categories: {
                            room_events: {
                                search_term: "hello",
                                filter: expectedFilter,
                                order_by: SearchOrderBy.Recent,
                                event_context: {
                                    before_limit: 1,
                                    after_limit: 1,
                                    include_profile: true,
                                },
                            },
                        },
                    },
                },
                undefined,
            );
            // 查询体保留在结果中，供 next_batch 分页复用
            expect(results._query?.search_categories.room_events.filter).toEqual(expectedFilter);
        });

        it("retains the active filters when paginating with next_batch", async () => {
            const client = createTestClient();
            vi.mocked(client.search).mockResolvedValue(mockSearchResponse("cursor-1"));
            vi.mocked(client.processRoomEventsSearch).mockImplementation((searchResults, response) => {
                searchResults.next_batch = response.search_categories.room_events.next_batch;
                searchResults.count = response.search_categories.room_events.count;
                return searchResults as any;
            });
            // 模拟 SDK 的 backPaginateRoomEventsSearch：复用 _query 并携带 next_batch
            const backPaginate = vi.fn(async (searchResults: any) => {
                const response = await client.search(
                    {
                        body: searchResults._query,
                        next_batch: searchResults.next_batch,
                    },
                    searchResults.abortSignal,
                );
                return client.processRoomEventsSearch(searchResults, response as any);
            });
            (client as any).backPaginateRoomEventsSearch = backPaginate;

            const results = await eventSearch(client, "hello", "!room:server", undefined, filters);
            await searchPagination(client, results);

            expect(backPaginate).toHaveBeenCalledWith(results);
            expect(client.search).toHaveBeenCalledTimes(2);
            expect(client.search).toHaveBeenLastCalledWith(
                {
                    body: expect.objectContaining({
                        search_categories: {
                            room_events: expect.objectContaining({
                                search_term: "hello",
                                filter: expectedFilter,
                            }),
                        },
                    }),
                    next_batch: "cursor-1",
                },
                undefined,
            );
        });

        it("starts a fresh request without a cursor when filters change", async () => {
            const client = createTestClient();
            vi.mocked(client.search).mockResolvedValue(mockSearchResponse("cursor-1"));
            vi.mocked(client.processRoomEventsSearch).mockImplementation((searchResults, response) => {
                searchResults.next_batch = response.search_categories.room_events.next_batch;
                searchResults.count = response.search_categories.room_events.count;
                return searchResults as any;
            });

            await eventSearch(client, "hello", "!room:server", undefined, filters);
            const changedFilters: SearchFilters = {
                sender: "@bob:example.org",
                msgtypes: [],
                dateFrom: null,
                dateTo: null,
            };
            await eventSearch(client, "hello", "!room:server", undefined, changedFilters);

            expect(client.search).toHaveBeenCalledTimes(2);
            // 新筛选的首次请求不携带旧 next_batch（重置分页）
            const secondCall = vi.mocked(client.search).mock.calls[1][0];
            expect(secondCall).not.toHaveProperty("next_batch");
            expect(secondCall.body.search_categories.room_events.filter).toEqual({
                limit: 10,
                rooms: ["!room:server"],
                sender: "@bob:example.org",
            });
        });

        it("applies filters to the server side of combined all-rooms searches", async () => {
            const client = createTestClient();
            const mockEventIndex = {
                search: vi.fn().mockResolvedValue({ count: 0, results: [], highlights: [] }),
            };
            vi.spyOn(EventIndexPeg, "get").mockReturnValue(mockEventIndex as any);
            vi.mocked(client.search).mockResolvedValue(mockSearchResponse("server-cursor"));
            vi.mocked(client.processRoomEventsSearch).mockImplementation((searchResults) => searchResults as any);

            const results = await eventSearch(client, "hello", undefined, undefined, filters);

            expect(client.search).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        search_categories: {
                            room_events: expect.objectContaining({
                                filter: {
                                    limit: 10,
                                    sender: "@alice:example.org",
                                    msgtypes: ["m.text", "m.image"],
                                    origin_server_ts: expectedFilter.origin_server_ts,
                                },
                            }),
                        },
                    }),
                }),
                undefined,
            );
            expect(results._query?.search_categories.room_events.filter).toEqual({
                limit: 10,
                sender: "@alice:example.org",
                msgtypes: ["m.text", "m.image"],
                origin_server_ts: expectedFilter.origin_server_ts,
            });
        });

        it("retains active filters when paginating combined all-rooms searches", async () => {
            const client = createTestClient();
            const mockEventIndex = {
                search: vi.fn().mockResolvedValue({ count: 0, results: [], highlights: [] }),
            };
            vi.spyOn(EventIndexPeg, "get").mockReturnValue(mockEventIndex as any);
            vi.mocked(client.search).mockResolvedValue(mockSearchResponse("server-cursor"));
            vi.mocked(client.processRoomEventsSearch).mockImplementation((searchResults: any, response: any) => {
                searchResults.next_batch = response.search_categories.room_events.next_batch;
                searchResults.count = response.search_categories.room_events.count;
                return searchResults;
            });

            const results = await eventSearch(client, "hello", undefined, undefined, filters);
            expect(client.search).toHaveBeenCalledTimes(1);

            await searchPagination(client, results);

            expect(client.search).toHaveBeenCalledTimes(2);
            expect(client.search).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        search_categories: {
                            room_events: expect.objectContaining({
                                search_term: "hello",
                                filter: {
                                    limit: 10,
                                    sender: "@alice:example.org",
                                    msgtypes: ["m.text", "m.image"],
                                    origin_server_ts: expectedFilter.origin_server_ts,
                                },
                            }),
                        },
                    }),
                    next_batch: "server-cursor",
                }),
                undefined,
            );
        });
    });
});
