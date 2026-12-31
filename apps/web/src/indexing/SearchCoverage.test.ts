/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import { describe, it, expect, vi, afterEach } from "vitest";
import { type ISearchResults } from "matrix-js-sdk/src/matrix";

import EventIndexPeg from "./EventIndexPeg";
import type EventIndex from "./EventIndex";
import SettingsStore from "../settings/SettingsStore";
import { SearchScope, type ISeshatSearchResults } from "../Searching";
import {
    areLocalSearchResultsUnfiltered,
    getEmptyEncryptedSearchReason,
    getLocalIndexStatus,
    getSearchCoverage,
    getSearchResultSources,
    getSearchSourceKind,
    hasUnsearchableEncryptedRooms,
    isIndexIncompleteForSearch,
    LocalIndexStatus,
    readLocalIndexSnapshot,
    type LocalIndexSnapshot,
    type SearchResultSources,
} from "./SearchCoverage";

const baseSnapshot: LocalIndexSnapshot = {
    platformSupported: false,
    supportInstalled: false,
    hasIndex: false,
    error: undefined,
    indexingEnabled: true,
};

const webSnapshot: LocalIndexSnapshot = { ...baseSnapshot };

const desktopIndexReadySnapshot: LocalIndexSnapshot = {
    platformSupported: true,
    supportInstalled: true,
    hasIndex: true,
    error: undefined,
    indexingEnabled: true,
};

describe("SearchCoverage", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        EventIndexPeg.index = null;
        EventIndexPeg.error = undefined;
    });

    describe("getLocalIndexStatus", () => {
        it("reports Unsupported on web where the platform has no event index manager", () => {
            expect(getLocalIndexStatus(webSnapshot)).toBe(LocalIndexStatus.Unsupported);
        });

        it("reports Error when initialisation failed and no index instance is available", () => {
            expect(
                getLocalIndexStatus({
                    platformSupported: true,
                    supportInstalled: true,
                    hasIndex: false,
                    error: new Error("failed"),
                    indexingEnabled: true,
                }),
            ).toBe(LocalIndexStatus.Error);
        });

        it("prefers an available index instance over a stale error", () => {
            expect(
                getLocalIndexStatus({
                    ...desktopIndexReadySnapshot,
                    error: new Error("stale"),
                }),
            ).toBe(LocalIndexStatus.Available);
        });

        it("does not let a stale error override disabled, not-installed or unsupported states", () => {
            expect(
                getLocalIndexStatus({
                    platformSupported: true,
                    supportInstalled: true,
                    hasIndex: false,
                    error: new Error("stale"),
                    indexingEnabled: false,
                }),
            ).toBe(LocalIndexStatus.Disabled);
            expect(
                getLocalIndexStatus({
                    platformSupported: true,
                    supportInstalled: false,
                    supportCheckCompleted: true,
                    hasIndex: false,
                    error: new Error("stale"),
                    indexingEnabled: true,
                }),
            ).toBe(LocalIndexStatus.NotInstalled);
            expect(
                getLocalIndexStatus({
                    platformSupported: false,
                    supportInstalled: false,
                    hasIndex: false,
                    error: new Error("stale"),
                    indexingEnabled: true,
                }),
            ).toBe(LocalIndexStatus.Unsupported);
        });

        it("reports NotReady while the platform support check has not completed yet", () => {
            expect(
                getLocalIndexStatus({
                    platformSupported: true,
                    supportInstalled: false,
                    supportCheckCompleted: false,
                    hasIndex: false,
                    error: undefined,
                    indexingEnabled: true,
                }),
            ).toBe(LocalIndexStatus.NotReady);
        });

        it("reports NotInstalled when the platform supports indexing but the component is missing", () => {
            expect(
                getLocalIndexStatus({
                    platformSupported: true,
                    supportInstalled: false,
                    hasIndex: false,
                    error: undefined,
                    indexingEnabled: true,
                }),
            ).toBe(LocalIndexStatus.NotInstalled);
        });

        it("reports Disabled when the user disabled encrypted message search", () => {
            expect(
                getLocalIndexStatus({
                    platformSupported: true,
                    supportInstalled: true,
                    hasIndex: false,
                    error: undefined,
                    indexingEnabled: false,
                }),
            ).toBe(LocalIndexStatus.Disabled);
        });

        it("reports NotReady when indexing is supported and enabled but not initialised yet", () => {
            expect(
                getLocalIndexStatus({
                    platformSupported: true,
                    supportInstalled: true,
                    hasIndex: false,
                    error: undefined,
                    indexingEnabled: true,
                }),
            ).toBe(LocalIndexStatus.NotReady);
        });
    });

    describe("readLocalIndexSnapshot", () => {
        it("reads platform capability, index instance, error and setting", () => {
            vi.spyOn(EventIndexPeg, "platformHasSupport").mockReturnValue(true);
            vi.spyOn(EventIndexPeg, "supportIsInstalled").mockReturnValue(true);
            vi.spyOn(EventIndexPeg, "supportCheckCompleted").mockReturnValue(true);
            vi.spyOn(EventIndexPeg, "get").mockReturnValue({} as EventIndex);
            const error = new Error("boom");
            EventIndexPeg.error = error;
            vi.spyOn(SettingsStore, "getValueAt").mockReturnValue(false);

            expect(readLocalIndexSnapshot()).toEqual({
                platformSupported: true,
                supportInstalled: true,
                supportCheckCompleted: true,
                hasIndex: true,
                error,
                indexingEnabled: false,
            });
        });
    });

    describe("getSearchResultSources / getSearchSourceKind", () => {
        const serverQuery = { search_categories: { room_events: { search_term: "test" } } } as ISearchResults["_query"];

        it("detects server-only results", () => {
            const results: ISearchResults = { results: [], highlights: [], _query: serverQuery };
            const sources = getSearchResultSources(results);
            expect(sources).toEqual({ server: true, local: false });
            expect(getSearchSourceKind(sources)).toBe("server");
        });

        it("detects local-only results from the encrypted room search path", () => {
            const results: ISeshatSearchResults = {
                results: [],
                highlights: [],
                seshatQuery: {
                    search_term: "test",
                    before_limit: 1,
                    after_limit: 1,
                    order_by_recency: true,
                    limit: 10,
                },
            };
            const sources = getSearchResultSources(results);
            expect(sources).toEqual({ server: false, local: true });
            expect(getSearchSourceKind(sources)).toBe("local");
        });

        it("detects combined server and local results", () => {
            const results: ISeshatSearchResults = {
                results: [],
                highlights: [],
                _query: serverQuery,
                seshatQuery: {
                    search_term: "test",
                    before_limit: 1,
                    after_limit: 1,
                    order_by_recency: true,
                    limit: 10,
                },
            };
            const sources = getSearchResultSources(results);
            expect(sources).toEqual({ server: true, local: true });
            expect(getSearchSourceKind(sources)).toBe("both");
        });

        it("keeps reporting sources for empty result sets", () => {
            const results: ISearchResults = { results: [], highlights: [], count: 0, _query: serverQuery };
            expect(getSearchResultSources(results)).toEqual({ server: true, local: false });
        });

        it("returns null when there is no result or no source information", () => {
            expect(getSearchResultSources(null)).toBeNull();
            expect(getSearchResultSources(undefined)).toBeNull();
            expect(getSearchResultSources({ results: [], highlights: [] })).toBeNull();
            expect(getSearchSourceKind(null)).toBeNull();
            expect(getSearchSourceKind({ server: false, local: false } as SearchResultSources)).toBeNull();
        });
    });

    describe("areLocalSearchResultsUnfiltered", () => {
        const activeFilters = {
            sender: "@alice:example.org",
            msgtypes: ["m.text" as const],
            dateFrom: null,
            dateTo: null,
        };
        const defaultFilters = { sender: "", msgtypes: [], dateFrom: null, dateTo: null };

        it("returns false without active filters", () => {
            expect(
                areLocalSearchResultsUnfiltered({
                    filters: defaultFilters,
                    scope: SearchScope.All,
                    isRoomEncrypted: true,
                    results: { results: [], highlights: [], seshatQuery: {} } as unknown as ISeshatSearchResults,
                }),
            ).toBe(false);
        });

        it("returns true for combined or local results with active filters", () => {
            expect(
                areLocalSearchResultsUnfiltered({
                    filters: activeFilters,
                    scope: SearchScope.All,
                    isRoomEncrypted: false,
                    results: { results: [], highlights: [], seshatQuery: {} } as unknown as ISeshatSearchResults,
                }),
            ).toBe(true);
            expect(
                areLocalSearchResultsUnfiltered({
                    filters: activeFilters,
                    scope: SearchScope.Room,
                    isRoomEncrypted: true,
                    results: { results: [], highlights: [] },
                }),
            ).toBe(true);
        });

        it("returns false for server-only results outside encrypted rooms", () => {
            expect(
                areLocalSearchResultsUnfiltered({
                    filters: activeFilters,
                    scope: SearchScope.Room,
                    isRoomEncrypted: false,
                    results: { results: [], highlights: [] },
                }),
            ).toBe(false);
        });
    });

    describe("getSearchCoverage", () => {
        it("explains that encrypted rooms cannot be searched on web for a room search", () => {
            const coverage = getSearchCoverage({
                snapshot: webSnapshot,
                scope: SearchScope.Room,
                isRoomEncrypted: true,
            });

            expect(coverage.status).toBe(LocalIndexStatus.Unsupported);
            expect(coverage.includesEncryptedRooms).toBe(true);
            expect(coverage.encryptedRoomsSearchable).toBe(false);
            expect(hasUnsearchableEncryptedRooms(coverage)).toBe(true);
        });

        it("does not restrict a plaintext room search on web", () => {
            const coverage = getSearchCoverage({
                snapshot: webSnapshot,
                scope: SearchScope.Room,
                isRoomEncrypted: false,
            });

            expect(coverage.includesEncryptedRooms).toBe(false);
            expect(hasUnsearchableEncryptedRooms(coverage)).toBe(false);
        });

        it("treats all-rooms searches from plaintext rooms as including encrypted rooms", () => {
            const coverage = getSearchCoverage({
                snapshot: webSnapshot,
                scope: SearchScope.All,
                isRoomEncrypted: false,
            });

            expect(coverage.includesEncryptedRooms).toBe(true);
            expect(hasUnsearchableEncryptedRooms(coverage)).toBe(true);
        });

        it("marks a desktop index that is still backfilling as partial", () => {
            const coverage = getSearchCoverage({
                snapshot: desktopIndexReadySnapshot,
                scope: SearchScope.Room,
                isRoomEncrypted: true,
                indexIncomplete: true,
            });

            expect(coverage.status).toBe(LocalIndexStatus.Available);
            expect(coverage.encryptedRoomsSearchable).toBe(true);
            expect(coverage.partial).toBe(true);
            expect(hasUnsearchableEncryptedRooms(coverage)).toBe(false);
        });

        it("does not mark a complete desktop index as partial", () => {
            const coverage = getSearchCoverage({
                snapshot: desktopIndexReadySnapshot,
                scope: SearchScope.All,
                isRoomEncrypted: false,
                indexIncomplete: false,
            });

            expect(coverage.partial).toBe(false);
            expect(coverage.encryptedRoomsSearchable).toBe(true);
        });

        it("treats encrypted coverage as unavailable when the index errored or is disabled", () => {
            for (const snapshot of [
                { ...baseSnapshot, platformSupported: true, supportInstalled: true, error: new Error("x") },
                { ...baseSnapshot, platformSupported: true, supportInstalled: true, indexingEnabled: false },
            ]) {
                const coverage = getSearchCoverage({
                    snapshot,
                    scope: SearchScope.All,
                    isRoomEncrypted: false,
                });
                expect(coverage.encryptedRoomsSearchable).toBe(false);
                expect(hasUnsearchableEncryptedRooms(coverage)).toBe(true);
            }
        });

        it("does not claim encrypted rooms are in scope for an all-rooms search when none exist", () => {
            const coverage = getSearchCoverage({
                snapshot: webSnapshot,
                scope: SearchScope.All,
                isRoomEncrypted: false,
                hasEncryptedRooms: false,
            });
            expect(coverage.includesEncryptedRooms).toBe(false);
            expect(hasUnsearchableEncryptedRooms(coverage)).toBe(false);
            expect(getEmptyEncryptedSearchReason(coverage)).toBeNull();
        });

        it("distinguishes not-ready, disabled and error reasons for empty encrypted results", () => {
            const withoutIndex = { ...baseSnapshot, platformSupported: true, supportInstalled: true };
            const notReady = getSearchCoverage({
                snapshot: withoutIndex,
                scope: SearchScope.All,
                hasEncryptedRooms: true,
            });
            expect(getEmptyEncryptedSearchReason(notReady)).toBe("not_ready");

            const disabled = getSearchCoverage({
                snapshot: { ...withoutIndex, indexingEnabled: false },
                scope: SearchScope.All,
                hasEncryptedRooms: true,
            });
            expect(getEmptyEncryptedSearchReason(disabled)).toBe("disabled");

            const errored = getSearchCoverage({
                snapshot: { ...withoutIndex, error: new Error("failed") },
                scope: SearchScope.All,
                hasEncryptedRooms: true,
            });
            expect(getEmptyEncryptedSearchReason(errored)).toBe("error");

            const unsupported = getSearchCoverage({
                snapshot: webSnapshot,
                scope: SearchScope.All,
                hasEncryptedRooms: true,
            });
            expect(getEmptyEncryptedSearchReason(unsupported)).toBe("unavailable");
        });
    });

    describe("isIndexIncompleteForSearch", () => {
        const roomId = "!room:example.org";
        const otherRoom = "!other:example.org";

        it("reports incomplete while the searched room is queued", () => {
            expect(
                isIndexIncompleteForSearch({
                    scope: SearchScope.Room,
                    roomId,
                    crawlingRooms: new Set([roomId]),
                }),
            ).toBe(true);
        });

        it("reports incomplete when the room has no indexed events while other rooms crawl", () => {
            expect(
                isIndexIncompleteForSearch({
                    scope: SearchScope.Room,
                    roomId,
                    crawlingRooms: new Set([otherRoom]),
                    roomIndexed: false,
                }),
            ).toBe(true);
            expect(
                isIndexIncompleteForSearch({
                    scope: SearchScope.Room,
                    roomId,
                    crawlingRooms: new Set([otherRoom]),
                    roomIndexed: true,
                }),
            ).toBe(false);
            expect(
                isIndexIncompleteForSearch({
                    scope: SearchScope.Room,
                    roomId,
                    crawlingRooms: new Set([otherRoom]),
                    roomIndexed: undefined,
                }),
            ).toBe(false);
        });

        it("does not warn once the crawler has drained, even for an unindexed room", () => {
            expect(
                isIndexIncompleteForSearch({
                    scope: SearchScope.Room,
                    roomId,
                    crawlingRooms: new Set(),
                    roomIndexed: false,
                }),
            ).toBe(false);
        });

        it("uses the global crawler state for all-rooms searches and unresolved rooms", () => {
            expect(
                isIndexIncompleteForSearch({
                    scope: SearchScope.All,
                    crawlingRooms: new Set([otherRoom]),
                }),
            ).toBe(true);
            expect(
                isIndexIncompleteForSearch({
                    scope: SearchScope.All,
                    crawlingRooms: new Set(),
                }),
            ).toBe(false);
            expect(
                isIndexIncompleteForSearch({
                    scope: SearchScope.Room,
                    roomId: undefined,
                    crawlingRooms: new Set([otherRoom]),
                }),
            ).toBe(true);
        });
    });
});
