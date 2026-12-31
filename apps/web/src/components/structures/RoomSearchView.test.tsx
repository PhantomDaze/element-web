/*
Copyright 2024 New Vector Ltd.
Copyright 2022 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import React from "react";
import { act, render, screen } from "test-utils-rtl";
import {
    Room,
    type MatrixClient,
    type IEvent,
    MatrixEvent,
    EventType,
    SearchResult,
    type ISearchResults,
} from "matrix-js-sdk/src/matrix";

import { clientAndSDKContextRenderOptions, stubClient, TestSDKContext } from "test-utils";
import { RoomSearchView } from "./RoomSearchView";
import MatrixClientContext from "../../contexts/MatrixClientContext";
import { MatrixClientPeg } from "../../MatrixClientPeg";
import { searchPagination, SearchScope, type ISeshatSearchResults } from "../../Searching";
import SettingsStore from "../../settings/SettingsStore.ts";
import { SettingLevel } from "../../settings/SettingLevel.ts";
import EventIndexPeg from "../../indexing/EventIndexPeg";
import type EventIndex from "../../indexing/EventIndex";
import type * as Searching from "../../Searching";
import { DEFAULT_SEARCH_FILTERS } from "../../utils/SearchFilters";

vi.mock("../../Searching", async () => ({
    searchPagination: vi.fn(),
    SearchScope: (await vi.importActual<typeof Searching>("../../Searching")).SearchScope,
}));

describe("<RoomSearchView/>", () => {
    const eventMapper = (obj: Partial<IEvent>) => new MatrixEvent(obj);
    let client: MatrixClient;
    let sdkContext: TestSDKContext;
    let room: Room;

    beforeEach(async () => {
        stubClient();
        client = MatrixClientPeg.safeGet();
        sdkContext = new TestSDKContext();
        client.supportsThreads = vi.fn().mockReturnValue(true);
        room = new Room("!room:server", client, client.getSafeUserId());
        vi.mocked(client.getRoom).mockReturnValue(room);

        vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
    });

    it("should show a spinner before the promise resolves", async () => {
        const deferred = Promise.withResolvers<ISearchResults>();

        render(
            <RoomSearchView
                inProgress={true}
                term="search term"
                scope={SearchScope.All}
                promise={deferred.promise}
                className="someClass"
                onUpdate={vi.fn()}
            />,
        );

        await expect(screen.findByTestId("messagePanelSearchSpinner")).resolves.toBeVisible();
    });

    it("should render results when the promise resolves", async () => {
        render(
            <RoomSearchView
                inProgress={false}
                term="search term"
                scope={SearchScope.All}
                promise={Promise.resolve<ISearchResults>({
                    results: [
                        SearchResult.fromJson(
                            {
                                rank: 1,
                                result: {
                                    room_id: room.roomId,
                                    event_id: "$2",
                                    sender: client.getSafeUserId(),
                                    origin_server_ts: 1,
                                    content: { body: "Foo Test Bar", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                                context: {
                                    profile_info: {},
                                    events_before: [
                                        {
                                            room_id: room.roomId,
                                            event_id: "$1",
                                            sender: client.getSafeUserId(),
                                            origin_server_ts: 1,
                                            content: { body: "Before", msgtype: "m.text" },
                                            type: EventType.RoomMessage,
                                        },
                                    ],
                                    events_after: [
                                        {
                                            room_id: room.roomId,
                                            event_id: "$3",
                                            sender: client.getSafeUserId(),
                                            origin_server_ts: 1,
                                            content: { body: "After", msgtype: "m.text" },
                                            type: EventType.RoomMessage,
                                        },
                                    ],
                                },
                            },
                            eventMapper,
                        ),
                    ],
                    highlights: [],
                    count: 1,
                })}
                className="someClass"
                onUpdate={vi.fn()}
            />,
            clientAndSDKContextRenderOptions(client, sdkContext),
        );

        await expect(screen.findByText("Before")).resolves.toBeVisible();
        await expect(screen.findByText("Foo Test Bar")).resolves.toBeVisible();
        await expect(screen.findByText("After")).resolves.toBeVisible();
    });

    it("should highlight words correctly", async () => {
        render(
            <RoomSearchView
                inProgress={false}
                term="search term"
                scope={SearchScope.Room}
                promise={Promise.resolve<ISearchResults>({
                    results: [
                        SearchResult.fromJson(
                            {
                                rank: 1,
                                result: {
                                    room_id: room.roomId,
                                    event_id: "$2",
                                    sender: client.getSafeUserId(),
                                    origin_server_ts: 1,
                                    content: { body: "Foo Test Bar", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                                context: {
                                    profile_info: {},
                                    events_before: [],
                                    events_after: [],
                                },
                            },
                            eventMapper,
                        ),
                    ],
                    highlights: ["test"],
                    count: 1,
                })}
                className="someClass"
                onUpdate={vi.fn()}
            />,
            clientAndSDKContextRenderOptions(client, sdkContext),
        );

        const text = await screen.findByText("Test");
        expect(text).toHaveClass("mx_EventTile_searchHighlight");
    });

    it("should show spinner above results when backpaginating", async () => {
        const searchResults: ISearchResults = {
            results: [
                SearchResult.fromJson(
                    {
                        rank: 1,
                        result: {
                            room_id: room.roomId,
                            event_id: "$2",
                            sender: client.getSafeUserId(),
                            origin_server_ts: 1,
                            content: { body: "Foo Test Bar", msgtype: "m.text" },
                            type: EventType.RoomMessage,
                        },
                        context: {
                            profile_info: {},
                            events_before: [],
                            events_after: [],
                        },
                    },
                    eventMapper,
                ),
            ],
            highlights: ["test"],
            next_batch: "next_batch",
            count: 2,
        };

        vi.mocked(searchPagination).mockResolvedValue({
            ...searchResults,
            results: [
                ...searchResults.results,
                SearchResult.fromJson(
                    {
                        rank: 1,
                        result: {
                            room_id: room.roomId,
                            event_id: "$4",
                            sender: client.getSafeUserId(),
                            origin_server_ts: 4,
                            content: { body: "Potato", msgtype: "m.text" },
                            type: EventType.RoomMessage,
                        },
                        context: {
                            profile_info: {},
                            events_before: [],
                            events_after: [],
                        },
                    },
                    eventMapper,
                ),
            ],
            next_batch: undefined,
        });
        const onUpdate = vi.fn();

        const { rerender } = render(
            <RoomSearchView
                inProgress={true}
                term="search term"
                scope={SearchScope.All}
                promise={Promise.resolve(searchResults)}
                className="someClass"
                onUpdate={onUpdate}
            />,
            clientAndSDKContextRenderOptions(client, sdkContext),
        );

        await screen.findByRole("progressbar");
        await screen.findByText("Potato");
        expect(onUpdate).toHaveBeenCalledWith(false, expect.objectContaining({}), null);

        rerender(
            <RoomSearchView
                inProgress={false}
                term="search term"
                scope={SearchScope.All}
                promise={Promise.resolve(searchResults)}
                className="someClass"
                onUpdate={vi.fn()}
            />,
        );

        expect(screen.queryByRole("progressbar")).toBeFalsy();
    });

    // oxlint-disable-next-line vitest/expect-expect
    it("should handle resolutions after unmounting sanely", async () => {
        const deferred = Promise.withResolvers<ISearchResults>();

        const { unmount } = render(
            <MatrixClientContext.Provider value={client}>
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={deferred.promise}
                    className="someClass"
                    onUpdate={vi.fn()}
                />
            </MatrixClientContext.Provider>,
        );

        unmount();
        deferred.resolve({
            results: [],
            highlights: [],
        });
    });

    // oxlint-disable-next-line vitest/expect-expect
    it("should handle rejections after unmounting sanely", async () => {
        const deferred = Promise.withResolvers<ISearchResults>();

        const { unmount } = render(
            <MatrixClientContext.Provider value={client}>
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={deferred.promise}
                    className="someClass"
                    onUpdate={vi.fn()}
                />
            </MatrixClientContext.Provider>,
        );

        unmount();
        deferred.reject({
            results: [],
            highlights: [],
        });
    });

    it("report error if one is encountered", async () => {
        const onUpdate = vi.fn();
        const deferred = Promise.withResolvers<ISearchResults>();

        render(
            <MatrixClientContext.Provider value={client}>
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={deferred.promise}
                    className="someClass"
                    onUpdate={onUpdate}
                />
            </MatrixClientContext.Provider>,
        );
        deferred.reject("Some error");
        try {
            // Wait for RoomSearchView to process the promise
            await deferred.promise;
        } catch {}

        expect(onUpdate).toHaveBeenCalledWith(false, null, "Some error");
        expect(onUpdate).toHaveBeenCalledTimes(2);
    });

    it("shows a friendly message when the filter is rejected with M_INVALID_PARAM", async () => {
        const deferred = Promise.withResolvers<ISearchResults>();
        deferred.promise.catch(() => {});

        render(
            <MatrixClientContext.Provider value={client}>
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={deferred.promise}
                    className="someClass"
                    onUpdate={vi.fn()}
                />
            </MatrixClientContext.Provider>,
        );
        deferred.reject({ errcode: "M_INVALID_PARAM", message: "Invalid filter" });

        const error = await screen.findByTestId("search-error");
        expect(error).toHaveTextContent(
            "The search filter is invalid. Check the sender user ID and date range, then try again.",
        );
        expect(error).not.toHaveTextContent("Invalid filter");
    });

    it("shows the original error message for other search failures", async () => {
        const deferred = Promise.withResolvers<ISearchResults>();
        deferred.promise.catch(() => {});

        render(
            <MatrixClientContext.Provider value={client}>
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={deferred.promise}
                    className="someClass"
                    onUpdate={vi.fn()}
                />
            </MatrixClientContext.Provider>,
        );
        deferred.reject(new Error("Server unavailable"));

        await expect(screen.findByTestId("search-error")).resolves.toHaveTextContent("Server unavailable");
    });

    it("shows the original message for a non-filter M_INVALID_PARAM error", async () => {
        const deferred = Promise.withResolvers<ISearchResults>();
        deferred.promise.catch(() => {});

        render(
            <MatrixClientContext.Provider value={client}>
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={deferred.promise}
                    className="someClass"
                    onUpdate={vi.fn()}
                />
            </MatrixClientContext.Provider>,
        );
        deferred.reject({ errcode: "M_INVALID_PARAM", message: "Invalid parameter: next_batch has expired" });

        const error = await screen.findByTestId("search-error");
        expect(error).toHaveTextContent("Invalid parameter: next_batch has expired");
        expect(error).not.toHaveTextContent("The search filter is invalid");
    });

    it("shows the original scan limit message for M_INVALID_PARAM", async () => {
        const deferred = Promise.withResolvers<ISearchResults>();
        deferred.promise.catch(() => {});

        render(
            <MatrixClientContext.Provider value={client}>
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={deferred.promise}
                    className="someClass"
                    onUpdate={vi.fn()}
                />
            </MatrixClientContext.Provider>,
        );
        deferred.reject({
            errcode: "M_INVALID_PARAM",
            message: "Search scan limit exceeded; narrow the query or room filter.",
        });

        const error = await screen.findByTestId("search-error");
        expect(error).toHaveTextContent("Search scan limit exceeded; narrow the query or room filter.");
        expect(error).not.toHaveTextContent("The search filter is invalid");
    });

    it("keeps existing results when a pagination request fails", async () => {
        const searchResults: ISearchResults = {
            results: [
                SearchResult.fromJson(
                    {
                        rank: 1,
                        result: {
                            room_id: room.roomId,
                            event_id: "$2",
                            sender: client.getSafeUserId(),
                            origin_server_ts: 1,
                            content: { body: "Existing result", msgtype: "m.text" },
                            type: EventType.RoomMessage,
                        },
                        context: {
                            profile_info: {},
                            events_before: [],
                            events_after: [],
                        },
                    },
                    eventMapper,
                ),
            ],
            highlights: [],
            next_batch: "next_batch",
            count: 2,
        };
        vi.mocked(searchPagination).mockRejectedValue(new Error("Pagination failed"));
        const onUpdate = vi.fn();

        render(
            <RoomSearchView
                inProgress={false}
                term="search term"
                scope={SearchScope.All}
                promise={Promise.resolve(searchResults)}
                className="someClass"
                onUpdate={onUpdate}
            />,
            clientAndSDKContextRenderOptions(client, sdkContext),
        );

        await screen.findByText("Existing result");
        const error = await screen.findByTestId("search-error");
        expect(error).toHaveTextContent("Pagination failed");
        // 已有结果保留，且错误通过 onUpdate 上报（RoomView 会保留原计数）
        expect(screen.getByText("Existing result")).toBeInTheDocument();
        expect(onUpdate).toHaveBeenCalledWith(false, null, expect.objectContaining({ message: "Pagination failed" }));
    });

    it("shows the empty state when no results match the filters", async () => {
        render(
            <RoomSearchView
                inProgress={false}
                term="search term"
                scope={SearchScope.All}
                promise={Promise.resolve<ISearchResults>({
                    results: [],
                    highlights: [],
                    count: 0,
                })}
                className="someClass"
                onUpdate={vi.fn()}
            />,
            clientAndSDKContextRenderOptions(client, sdkContext),
        );

        expect(await screen.findByText("No results")).toBeInTheDocument();
    });

    it("does not report an aborted search as an error", async () => {
        const onUpdate = vi.fn();
        const deferred = Promise.withResolvers<ISearchResults>();

        render(
            <MatrixClientContext.Provider value={client}>
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={deferred.promise}
                    className="someClass"
                    onUpdate={onUpdate}
                />
            </MatrixClientContext.Provider>,
        );
        // What fetch rejects with when RoomView aborts the search to open one of its results.
        deferred.reject(new DOMException("signal is aborted without reason", "AbortError"));
        try {
            // Wait for RoomSearchView to process the promise
            await deferred.promise;
        } catch {}

        expect(onUpdate).toHaveBeenCalledTimes(1);
        expect(onUpdate).toHaveBeenCalledWith(true, null, null);
    });

    it("should combine search results when the query is present in multiple sucessive messages", async () => {
        const searchResults: ISearchResults = {
            results: [
                SearchResult.fromJson(
                    {
                        rank: 1,
                        result: {
                            room_id: room.roomId,
                            event_id: "$4",
                            sender: client.getUserId() ?? "",
                            origin_server_ts: 1,
                            content: { body: "Foo2", msgtype: "m.text" },
                            type: EventType.RoomMessage,
                        },
                        context: {
                            profile_info: {},
                            events_before: [
                                {
                                    room_id: room.roomId,
                                    event_id: "$3",
                                    sender: client.getUserId() ?? "",
                                    origin_server_ts: 1,
                                    content: { body: "Between", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                            ],
                            events_after: [
                                {
                                    room_id: room.roomId,
                                    event_id: "$5",
                                    sender: client.getUserId() ?? "",
                                    origin_server_ts: 1,
                                    content: { body: "After", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                            ],
                        },
                    },
                    eventMapper,
                ),
                SearchResult.fromJson(
                    {
                        rank: 1,
                        result: {
                            room_id: room.roomId,
                            event_id: "$2",
                            sender: client.getUserId() ?? "",
                            origin_server_ts: 1,
                            content: { body: "Foo", msgtype: "m.text" },
                            type: EventType.RoomMessage,
                        },
                        context: {
                            profile_info: {},
                            events_before: [
                                {
                                    room_id: room.roomId,
                                    event_id: "$1",
                                    sender: client.getUserId() ?? "",
                                    origin_server_ts: 1,
                                    content: { body: "Before", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                            ],
                            events_after: [
                                {
                                    room_id: room.roomId,
                                    event_id: "$3",
                                    sender: client.getUserId() ?? "",
                                    origin_server_ts: 1,
                                    content: { body: "Between", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                            ],
                        },
                    },
                    eventMapper,
                ),
            ],
            highlights: [],
            next_batch: "",
            count: 1,
        };

        render(
            <RoomSearchView
                inProgress={false}
                term="search term"
                scope={SearchScope.All}
                promise={Promise.resolve(searchResults)}
                className="someClass"
                onUpdate={vi.fn()}
            />,
            clientAndSDKContextRenderOptions(client, sdkContext),
        );

        const beforeNode = await screen.findByText("Before");
        const fooNode = await screen.findByText("Foo");
        const betweenNode = await screen.findByText("Between");
        const foo2Node = await screen.findByText("Foo2");
        const afterNode = await screen.findByText("After");

        expect((await screen.findAllByText("Between")).length).toBe(1);

        expect(beforeNode.compareDocumentPosition(fooNode) == Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(fooNode.compareDocumentPosition(betweenNode) == Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(betweenNode.compareDocumentPosition(foo2Node) == Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(foo2Node.compareDocumentPosition(afterNode) == Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("should pass appropriate permalink creator for all rooms search", async () => {
        await SettingsStore.setValue("alwaysShowTimestamps", null, SettingLevel.DEVICE, true);
        const room2 = new Room("!room2:server", client, client.getSafeUserId());
        const room3 = new Room("!room3:server", client, client.getSafeUserId());
        vi.mocked(client.getRoom).mockImplementation(
            (roomId) => [room, room2, room3].find((r) => r.roomId === roomId) ?? null,
        );

        render(
            <RoomSearchView
                inProgress={false}
                term="search term"
                scope={SearchScope.All}
                promise={Promise.resolve<ISearchResults>({
                    results: [
                        SearchResult.fromJson(
                            {
                                rank: 1,
                                result: {
                                    room_id: room.roomId,
                                    event_id: "$2",
                                    sender: client.getSafeUserId(),
                                    origin_server_ts: 1,
                                    content: { body: "Room 1", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                                context: {
                                    profile_info: {},
                                    events_before: [],
                                    events_after: [],
                                },
                            },
                            eventMapper,
                        ),
                        SearchResult.fromJson(
                            {
                                rank: 2,
                                result: {
                                    room_id: room2.roomId,
                                    event_id: "$22",
                                    sender: client.getSafeUserId(),
                                    origin_server_ts: 1,
                                    content: { body: "Room 2", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                                context: {
                                    profile_info: {},
                                    events_before: [],
                                    events_after: [],
                                },
                            },
                            eventMapper,
                        ),
                        SearchResult.fromJson(
                            {
                                rank: 2,
                                result: {
                                    room_id: room2.roomId,
                                    event_id: "$23",
                                    sender: client.getSafeUserId(),
                                    origin_server_ts: 2,
                                    content: { body: "Room 2 message 2", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                                context: {
                                    profile_info: {},
                                    events_before: [],
                                    events_after: [],
                                },
                            },
                            eventMapper,
                        ),
                        SearchResult.fromJson(
                            {
                                rank: 3,
                                result: {
                                    room_id: room3.roomId,
                                    event_id: "$32",
                                    sender: client.getSafeUserId(),
                                    origin_server_ts: 1,
                                    content: { body: "Room 3", msgtype: "m.text" },
                                    type: EventType.RoomMessage,
                                },
                                context: {
                                    profile_info: {},
                                    events_before: [],
                                    events_after: [],
                                },
                            },
                            eventMapper,
                        ),
                    ],
                    highlights: [],
                    count: 1,
                })}
                className="someClass"
                onUpdate={vi.fn()}
            />,
            clientAndSDKContextRenderOptions(client, sdkContext),
        );

        const event1 = await screen.findByText("Room 1");
        expect(event1.closest(".mx_EventTile_line")!.querySelector("a")).toHaveAttribute(
            "href",
            `https://matrix.to/#/${room.roomId}/$2`,
        );

        const event2 = await screen.findByText("Room 2");
        expect(event2.closest(".mx_EventTile_line")!.querySelector("a")).toHaveAttribute(
            "href",
            `https://matrix.to/#/${room2.roomId}/$22`,
        );

        const event2Message2 = await screen.findByText("Room 2 message 2");
        expect(event2Message2.closest(".mx_EventTile_line")!.querySelector("a")).toHaveAttribute(
            "href",
            `https://matrix.to/#/${room2.roomId}/$23`,
        );

        const event3 = await screen.findByText("Room 3");
        expect(event3.closest(".mx_EventTile_line")!.querySelector("a")).toHaveAttribute(
            "href",
            `https://matrix.to/#/${room3.roomId}/$32`,
        );
    });
    describe("search coverage", () => {
        const serverQuery = {
            search_categories: { room_events: { search_term: "search term" } },
        } as ISearchResults["_query"];

        const seshatQuery = {
            search_term: "search term",
            before_limit: 1,
            after_limit: 1,
            order_by_recency: true,
            limit: 10,
        };

        const mockIndexSnapshot = (hasIndex: boolean, platformSupported: boolean): void => {
            vi.spyOn(EventIndexPeg, "platformHasSupport").mockReturnValue(platformSupported);
            vi.spyOn(EventIndexPeg, "supportIsInstalled").mockReturnValue(platformSupported);
            vi.spyOn(EventIndexPeg, "get").mockReturnValue(hasIndex ? ({} as EventIndex) : null);
            EventIndexPeg.error = undefined;
            vi.spyOn(SettingsStore, "getValueAt").mockReturnValue(true);
        };

        const makeResults = (opts: { server?: boolean; local?: boolean; empty?: boolean }): ISearchResults => {
            const results: ISeshatSearchResults = {
                results: opts.empty
                    ? []
                    : [
                          SearchResult.fromJson(
                              {
                                  rank: 1,
                                  result: {
                                      room_id: room.roomId,
                                      event_id: "$2",
                                      sender: client.getSafeUserId(),
                                      origin_server_ts: 1,
                                      content: { body: "Foo Test Bar", msgtype: "m.text" },
                                      type: EventType.RoomMessage,
                                  },
                                  context: {
                                      profile_info: {},
                                      events_before: [],
                                      events_after: [],
                                  },
                              },
                              eventMapper,
                          ),
                      ],
                highlights: ["test"],
                count: opts.empty ? 0 : 1,
                ...(opts.server ? { _query: serverQuery } : {}),
                ...(opts.local ? { seshatQuery } : {}),
            };
            return results;
        };

        afterEach(() => {
            EventIndexPeg.error = undefined;
        });

        it("labels server-only results", async () => {
            mockIndexSnapshot(false, false);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.Room}
                    promise={Promise.resolve(makeResults({ server: true }))}
                    className="someClass"
                    isRoomEncrypted={false}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            const label = await screen.findByTestId("search-coverage-label");
            expect(label).toHaveTextContent("Results from server search (unencrypted messages)");
        });

        it("labels local encrypted index results", async () => {
            mockIndexSnapshot(true, true);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.Room}
                    promise={Promise.resolve(makeResults({ local: true }))}
                    className="someClass"
                    isRoomEncrypted={true}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            const label = await screen.findByTestId("search-coverage-label");
            expect(label).toHaveTextContent("Results from this device's encrypted message index");
        });

        it("labels combined server and local results", async () => {
            mockIndexSnapshot(true, true);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={Promise.resolve(makeResults({ server: true, local: true }))}
                    className="someClass"
                    isRoomEncrypted={false}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            const label = await screen.findByTestId("search-coverage-label");
            expect(label).toHaveTextContent(
                "Results from server search (unencrypted messages) and this device's encrypted message index",
            );
        });

        it("shows a visible hint when active filters do not apply to local encrypted results", async () => {
            mockIndexSnapshot(true, true);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={Promise.resolve(makeResults({ server: true, local: true }))}
                    className="someClass"
                    isRoomEncrypted={false}
                    filters={{ ...DEFAULT_SEARCH_FILTERS, msgtypes: ["m.text"] }}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            const hint = await screen.findByTestId("search-local-filter-hint");
            expect(hint).toHaveTextContent("Filters don't apply to encrypted results from this device's local index.");
            // 原有的来源提示仍然保留
            expect(screen.getByTestId("search-coverage-label")).toBeInTheDocument();
        });

        it("shows the local filter limitation hint for an encrypted room search with active filters", async () => {
            mockIndexSnapshot(true, true);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.Room}
                    promise={Promise.resolve(makeResults({ local: true }))}
                    className="someClass"
                    isRoomEncrypted={true}
                    filters={{ ...DEFAULT_SEARCH_FILTERS, sender: "@alice:example.org" }}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await expect(screen.findByTestId("search-local-filter-hint")).resolves.toBeVisible();
        });

        it("does not show the local filter limitation hint without active filters", async () => {
            mockIndexSnapshot(true, true);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={Promise.resolve(makeResults({ server: true, local: true }))}
                    className="someClass"
                    isRoomEncrypted={false}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await screen.findByTestId("search-coverage-label");
            expect(screen.queryByTestId("search-local-filter-hint")).not.toBeInTheDocument();
        });

        it("explains missing encrypted history on web instead of implying there is no history", async () => {
            mockIndexSnapshot(false, false);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={Promise.resolve(makeResults({ server: true, empty: true }))}
                    className="someClass"
                    isRoomEncrypted={false}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await screen.findByText("No results");
            expect(screen.getByTestId("search-empty-explanation")).toHaveTextContent(
                "Encrypted messages can't be searched on this device, so matching history may exist that isn't shown here.",
            );
            expect(screen.queryByTestId("search-coverage-label")).not.toBeInTheDocument();
        });

        it("explains missing encrypted history for an encrypted room on web", async () => {
            mockIndexSnapshot(false, false);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.Room}
                    promise={Promise.resolve(makeResults({ server: true, empty: true }))}
                    className="someClass"
                    isRoomEncrypted={true}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await screen.findByText("No results");
            expect(screen.getByTestId("search-empty-explanation")).toBeInTheDocument();
        });

        it("does not add the encrypted-missing explanation when the desktop index is ready", async () => {
            mockIndexSnapshot(true, true);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.Room}
                    promise={Promise.resolve(makeResults({ local: true, empty: true }))}
                    className="someClass"
                    isRoomEncrypted={true}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await screen.findByText("No results");
            expect(screen.queryByTestId("search-empty-explanation")).not.toBeInTheDocument();
        });

        it("explains that encrypted search is still starting instead of saying it cannot search", async () => {
            mockIndexSnapshot(false, true);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={Promise.resolve(makeResults({ server: true, empty: true }))}
                    className="someClass"
                    isRoomEncrypted={false}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await screen.findByText("No results");
            expect(screen.getByTestId("search-empty-explanation")).toHaveTextContent("still starting");
            expect(screen.getByTestId("search-empty-explanation")).not.toHaveTextContent("can't be searched");
        });

        it("explains when encrypted search is disabled in settings", async () => {
            mockIndexSnapshot(false, true);
            vi.spyOn(SettingsStore, "getValueAt").mockReturnValue(false);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.Room}
                    promise={Promise.resolve(makeResults({ server: true, empty: true }))}
                    className="someClass"
                    isRoomEncrypted={true}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await screen.findByText("No results");
            expect(screen.getByTestId("search-empty-explanation")).toHaveTextContent("turned off in settings");
        });

        it("explains a local index initialisation error", async () => {
            mockIndexSnapshot(false, true);
            EventIndexPeg.error = new Error("failed");

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.Room}
                    promise={Promise.resolve(makeResults({ server: true, empty: true }))}
                    className="someClass"
                    isRoomEncrypted={true}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await screen.findByText("No results");
            expect(screen.getByTestId("search-empty-explanation")).toHaveTextContent("failed to initialise");
        });

        it("does not claim encrypted coverage for all-rooms searches when no room is encrypted", async () => {
            mockIndexSnapshot(false, false);
            vi.mocked(client.getRooms).mockReturnValue([room]);
            vi.mocked(client.isRoomEncrypted).mockReturnValue(false);

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.All}
                    promise={Promise.resolve(makeResults({ server: true, empty: true }))}
                    className="someClass"
                    isRoomEncrypted={false}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await screen.findByText("No results");
            expect(screen.queryByTestId("search-empty-explanation")).not.toBeInTheDocument();
        });

        it("refreshes coverage when the enableEventIndexing setting changes", async () => {
            mockIndexSnapshot(false, true);
            let watchCallback: (() => void) | undefined;
            vi.spyOn(SettingsStore, "watchSetting").mockImplementation((_setting, _roomId, callback) => {
                watchCallback = callback as unknown as () => void;
                return "test-watcher";
            });
            vi.spyOn(SettingsStore, "unwatchSetting").mockImplementation(() => {});

            render(
                <RoomSearchView
                    inProgress={false}
                    term="search term"
                    scope={SearchScope.Room}
                    promise={Promise.resolve(makeResults({ server: true, empty: true }))}
                    className="someClass"
                    isRoomEncrypted={true}
                    onUpdate={vi.fn()}
                />,
                clientAndSDKContextRenderOptions(client, sdkContext),
            );

            await screen.findByText("No results");
            expect(screen.getByTestId("search-empty-explanation")).toHaveTextContent("still starting");

            vi.spyOn(SettingsStore, "getValueAt").mockReturnValue(false);
            act(() => {
                watchCallback?.();
            });

            expect(screen.getByTestId("search-empty-explanation")).toHaveTextContent("turned off in settings");
        });
    });
});
