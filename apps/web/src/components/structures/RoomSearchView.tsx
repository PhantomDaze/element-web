/*
Copyright 2024 New Vector Ltd.
Copyright 2015-2023 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, type Ref, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
    type ISearchResults,
    type IThreadBundledRelationship,
    type MatrixEvent,
    THREAD_RELATION_TYPE,
} from "matrix-js-sdk/src/matrix";
import { logger } from "matrix-js-sdk/src/logger";
import { SearchIcon } from "@vector-im/compound-design-tokens/assets/web/icons";

import ScrollPanel from "./ScrollPanel";
import Spinner from "../views/elements/Spinner";
import { _t } from "../../languageHandler";
import { haveRendererForEvent } from "../../events/EventTileFactory";
import SearchResultTile from "../views/rooms/SearchResultTile";
import { searchPagination, SearchScope } from "../../Searching";
import {
    areLocalSearchResultsUnfiltered,
    getEmptyEncryptedSearchReason,
    getSearchCoverage,
    getSearchSourceKind,
    readLocalIndexSnapshot,
    type LocalIndexSnapshot,
} from "../../indexing/SearchCoverage";
import EventIndexPeg from "../../indexing/EventIndexPeg";
import SettingsStore from "../../settings/SettingsStore";
import MatrixClientContext from "../../contexts/MatrixClientContext";
import { RoomPermalinkCreator } from "../../utils/permalinks/Permalinks";
import { useScopedRoomContext } from "../../contexts/ScopedRoomContext.tsx";
import { DEFAULT_SEARCH_FILTERS, getSearchErrorMessage, type SearchFilters } from "../../utils/SearchFilters";

const DEBUG = false;
let debuglog = function (msg: string): void {};

/* istanbul ignore next */
if (DEBUG) {
    // using bind means that we get to keep useful line numbers in the console
    debuglog = logger.log.bind(console);
}

interface Props {
    term: string;
    scope: SearchScope;
    inProgress: boolean;
    promise: Promise<ISearchResults>;
    className: string;
    /** 当前房间是否加密，用于判断加密消息是否在搜索范围内。 */
    isRoomEncrypted?: boolean | null;
    /** 本次搜索使用的筛选条件，用于提示本地加密索引结果不受筛选影响。 */
    filters?: SearchFilters;
    onUpdate(this: void, inProgress: boolean, results: ISearchResults | null, error: Error | null): void;
    ref?: Ref<ScrollPanel>;
}

// XXX: todo: merge overlapping results somehow?
// XXX: why doesn't searching on name work?
export const RoomSearchView = ({
    term,
    scope,
    promise,
    className,
    isRoomEncrypted,
    filters,
    onUpdate,
    inProgress,
    ref,
}: Props): JSX.Element => {
    const client = useContext(MatrixClientContext);
    const roomContext = useScopedRoomContext("showHiddenEvents");
    const [highlights, setHighlights] = useState<string[] | null>(null);
    const [results, setResults] = useState<ISearchResults | null>(null);
    // 搜索失败（例如服务端返回 400 M_INVALID_PARAM）时展示错误状态，而不是一直显示加载动画
    const [error, setError] = useState<unknown>(null);
    const [localIndexSnapshot, setLocalIndexSnapshot] = useState<LocalIndexSnapshot>(() => readLocalIndexSnapshot());
    const aborted = useRef(false);
    // A map from room ID to permalink creator
    const permalinkCreators = useMemo(() => new Map<string, RoomPermalinkCreator>(), []);
    const innerRef = useRef<ScrollPanel>(null);

    useEffect(() => {
        return () => {
            permalinkCreators.forEach((pc) => pc.stop());
            permalinkCreators.clear();
        };
    }, [permalinkCreators]);

    // 搜索面板打开期间，设置变化或索引爬取状态变化时刷新本机索引快照
    useEffect(() => {
        const refresh = (): void => {
            setLocalIndexSnapshot(readLocalIndexSnapshot());
        };
        const watcherRef = SettingsStore.watchSetting("enableEventIndexing", null, refresh);
        const eventIndex = EventIndexPeg.get();
        if (eventIndex && typeof eventIndex.on === "function") {
            eventIndex.on("changedCheckpoint", refresh);
        }
        refresh();
        return () => {
            SettingsStore.unwatchSetting(watcherRef);
            if (eventIndex && typeof eventIndex.removeListener === "function") {
                eventIndex.removeListener("changedCheckpoint", refresh);
            }
        };
    }, []);

    const handleSearchResult = useCallback(
        (searchPromise: Promise<ISearchResults>): Promise<boolean> => {
            onUpdate(true, null, null);

            return searchPromise.then(
                async (results): Promise<boolean> => {
                    debuglog("search complete");
                    if (aborted.current) {
                        logger.error("Discarding stale search results");
                        return false;
                    }

                    // postgres on synapse returns us precise details of the strings
                    // which actually got matched for highlighting.
                    //
                    // In either case, we want to highlight the literal search term
                    // whether it was used by the search engine or not.

                    let highlights = results.highlights;
                    if (!highlights.includes(term)) {
                        highlights = highlights.concat(term);
                    }

                    // For overlapping highlights,
                    // favour longer (more specific) terms first
                    highlights = highlights.sort(function (a, b) {
                        return b.length - a.length;
                    });

                    for (const result of results.results) {
                        for (const event of result.context.getTimeline()) {
                            const bundledRelationship = event.getServerAggregatedRelation<IThreadBundledRelationship>(
                                THREAD_RELATION_TYPE.name,
                            );
                            if (!bundledRelationship || event.getThread()) continue;
                            const room = client.getRoom(event.getRoomId());
                            const thread = room?.findThreadForEvent(event);
                            if (thread) {
                                event.setThread(thread);
                            } else {
                                room?.createThread(event.getId()!, event, [], true);
                            }
                        }
                    }

                    setHighlights(highlights);
                    setError(null);
                    setResults({ ...results }); // copy to force a refresh
                    onUpdate(false, results, null);
                    return false;
                },
                (error) => {
                    if (aborted.current) {
                        logger.error("Discarding stale search results");
                        return false;
                    }
                    if (error?.name === "AbortError") {
                        // Opening a result aborts the search, which rejects whatever request is
                        // still in flight. We asked for that, so there is nothing to tell the user
                        // about — and the rejection can reach us before the unmount which would
                        // otherwise have set `aborted`.
                        debuglog("search aborted");
                        return false;
                    }
                    logger.error("Search failed", error);
                    setError(error);
                    onUpdate(false, null, error);
                    return false;
                },
            );
        },
        [client, term, onUpdate],
    );

    // Mount & unmount effect
    useEffect(() => {
        aborted.current = false;
        void handleSearchResult(promise);
        return () => {
            aborted.current = true;
        };
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    // 搜索失败且没有任何结果可展示时显示错误信息
    if (results === null && error !== null) {
        return (
            <div className="mx_RoomView_messagePanel mx_RoomView_searchError" role="alert" data-testid="search-error">
                {getSearchErrorMessage(error, _t("room|search|invalid_filter_error"))}
            </div>
        );
    }

    // show searching spinner
    if (results === null) {
        return (
            <div
                className="mx_RoomView_messagePanel mx_RoomView_messagePanelSearchSpinner"
                data-testid="messagePanelSearchSpinner"
            >
                <SearchIcon />
            </div>
        );
    }

    const onSearchResultsFillRequest = async (backwards: boolean): Promise<boolean> => {
        if (!backwards) {
            return false;
        }

        if (!results.next_batch) {
            debuglog("no more search results");
            return false;
        }

        debuglog("requesting more search results");
        const searchPromise = searchPagination(client, results);
        return handleSearchResult(searchPromise);
    };

    // 所有房间搜索只有在确实存在加密房间时才声明包含加密内容
    const rooms = client.getRooms();
    const hasEncryptedRooms =
        isRoomEncrypted === true || rooms.length === 0 || rooms.some((room) => client.isRoomEncrypted(room.roomId));
    const coverage = getSearchCoverage({
        snapshot: localIndexSnapshot,
        scope,
        isRoomEncrypted,
        hasEncryptedRooms,
        results,
    });
    const sourceKind = getSearchSourceKind(coverage.sources);
    const localResultsUnfiltered = areLocalSearchResultsUnfiltered({
        filters: filters ?? DEFAULT_SEARCH_FILTERS,
        scope,
        isRoomEncrypted,
        results,
    });
    const encryptedEmptyReason = getEmptyEncryptedSearchReason(coverage);
    const emptyExplanationKey =
        encryptedEmptyReason === "not_ready"
            ? "search_coverage|empty_encrypted_not_ready"
            : encryptedEmptyReason === "disabled"
              ? "search_coverage|empty_encrypted_disabled"
              : encryptedEmptyReason === "error"
                ? "search_coverage|empty_encrypted_error"
                : encryptedEmptyReason === "unavailable"
                  ? "search_coverage|empty_encrypted_unsearchable"
                  : null;

    const ret: JSX.Element[] = [];

    // 分页等后续请求失败时保留已有结果，并在结果上方提示错误
    if (error !== null) {
        ret.push(
            <li key="search-error" className="mx_RoomSearchView_error" role="alert" data-testid="search-error">
                {getSearchErrorMessage(error, _t("room|search|invalid_filter_error"))}
            </li>,
        );
    }

    if (inProgress) {
        ret.push(
            <li key="search-spinner">
                <Spinner />
            </li>,
        );
    }

    // 筛选条件不会作用于本机加密索引结果，必须显式提示，避免用户误以为结果已按筛选过滤
    if (localResultsUnfiltered) {
        ret.push(
            <li
                key="search-local-filter-hint"
                className="mx_RoomSearchView_filterHint"
                data-testid="search-local-filter-hint"
                role="note"
            >
                {_t("room|search|filter_local_index_results_hint")}
            </li>,
        );
    }

    // 在结果区域标注本次结果来自哪些搜索来源，避免用户误以为所有房间/历史都已搜索。
    if (sourceKind && results.results.length > 0) {
        const sourceKey =
            sourceKind === "both"
                ? "search_coverage|results_from_both"
                : sourceKind === "local"
                  ? "search_coverage|results_from_local"
                  : "search_coverage|results_from_server";
        ret.push(
            <li key="search-coverage" className="mx_RoomSearchView_coverage" data-testid="search-coverage-label">
                {_t(sourceKey)}
            </li>,
        );
    }

    if (!results.next_batch) {
        if (!results?.results?.length) {
            ret.push(
                <li key="search-top-marker">
                    <h2 className="mx_RoomView_topMarker">{_t("common|no_results")}</h2>
                    {emptyExplanationKey ? (
                        <p className="mx_RoomSearchView_emptyExplanation" data-testid="search-empty-explanation">
                            {_t(emptyExplanationKey)}
                        </p>
                    ) : null}
                </li>,
            );
        } else {
            ret.push(
                <li key="search-top-marker">
                    <h2 className="mx_RoomView_topMarker">{_t("no_more_results")}</h2>
                </li>,
            );
        }
    }

    const onRef = (e: ScrollPanel | null): void => {
        if (typeof ref === "function") {
            ref(e);
        } else if (!!ref) {
            ref.current = e;
        }
        innerRef.current = e;
    };

    let lastRoomId: string | undefined;
    let mergedTimeline: MatrixEvent[] = [];
    let ourEventsIndexes: number[] = [];

    for (let i = (results?.results?.length || 0) - 1; i >= 0; i--) {
        const result = results.results[i];

        const mxEv = result.context.getEvent();
        const roomId = mxEv.getRoomId()!;
        const room = client.getRoom(roomId);
        if (!room) {
            // if we do not have the room in js-sdk stores then hide it as we cannot easily show it
            // As per the spec, an all rooms search can create this condition,
            // it happens with Seshat but not Synapse.
            // It will make the result count not match the displayed count.
            logger.log("Hiding search result from an unknown room", roomId);
            continue;
        }

        if (!haveRendererForEvent(mxEv, client, roomContext.showHiddenEvents)) {
            // XXX: can this ever happen? It will make the result count
            // not match the displayed count.
            continue;
        }

        if (scope === SearchScope.All) {
            if (roomId !== lastRoomId) {
                ret.push(
                    <li key={mxEv.getId() + "-room"}>
                        <h2>
                            {_t("common|room")}: {room.name}
                        </h2>
                    </li>,
                );
                lastRoomId = roomId;
            }
        }

        const resultLink = "#/room/" + roomId + "/" + mxEv.getId();

        // merging two successive search result if the query is present in both of them
        const currentTimeline = result.context.getTimeline();
        const nextTimeline = i > 0 ? results.results[i - 1].context.getTimeline() : [];

        if (i > 0 && currentTimeline[currentTimeline.length - 1].getId() == nextTimeline[0].getId()) {
            // if this is the first searchResult we merge then add all values of the current searchResult
            if (mergedTimeline.length == 0) {
                for (let j = mergedTimeline.length == 0 ? 0 : 1; j < result.context.getTimeline().length; j++) {
                    mergedTimeline.push(currentTimeline[j]);
                }
                ourEventsIndexes.push(result.context.getOurEventIndex());
            }

            // merge the events of the next searchResult
            for (let j = 1; j < nextTimeline.length; j++) {
                mergedTimeline.push(nextTimeline[j]);
            }

            // add the index of the matching event of the next searchResult
            ourEventsIndexes.push(
                ourEventsIndexes[ourEventsIndexes.length - 1] + results.results[i - 1].context.getOurEventIndex() + 1,
            );

            continue;
        }

        if (mergedTimeline.length == 0) {
            mergedTimeline = result.context.getTimeline();
            ourEventsIndexes = [];
            ourEventsIndexes.push(result.context.getOurEventIndex());
        }

        let permalinkCreator = permalinkCreators.get(roomId);
        if (!permalinkCreator) {
            permalinkCreator = new RoomPermalinkCreator(room);
            permalinkCreator.start();
            // oxlint-disable-next-line react/immutability
            permalinkCreators.set(roomId, permalinkCreator);
        }

        ret.push(
            <SearchResultTile
                key={mxEv.getId()}
                timeline={mergedTimeline}
                ourEventsIndexes={ourEventsIndexes}
                searchHighlights={highlights ?? []}
                resultLink={resultLink}
                permalinkCreator={permalinkCreator}
            />,
        );

        ourEventsIndexes = [];
        mergedTimeline = [];
    }

    return (
        <ScrollPanel
            ref={onRef}
            className={"mx_RoomView_searchResultsPanel " + className}
            onFillRequest={onSearchResultsFillRequest}
        >
            <li className="mx_RoomView_scrollheader" />
            {ret}
        </ScrollPanel>
    );
};
