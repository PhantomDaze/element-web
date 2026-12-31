/*
Copyright 2024 New Vector Ltd.
Copyright 2019-2022 The Matrix.org Foundation C.I.C.
Copyright 2016 OpenMarket Ltd

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { createRef } from "react";
import {
    Filter,
    type EventTimelineSet,
    type IRoomTimelineData,
    type Direction,
    type MatrixEvent,
    MatrixEventEvent,
    type Room,
    RoomEvent,
    type TimelineWindow,
} from "matrix-js-sdk/src/matrix";
import { logger } from "matrix-js-sdk/src/logger";
import FilesIcon from "@vector-im/compound-design-tokens/assets/web/icons/files";

import { MatrixClientPeg } from "../../MatrixClientPeg";
import EventIndexPeg from "../../indexing/EventIndexPeg";
import type EventIndex from "../../indexing/EventIndex";
import { isIndexIncompleteForSearch } from "../../indexing/SearchCoverage";
import { SearchScope } from "../../Searching";
import { _t } from "../../languageHandler";
import SearchWarning, { WarningKind } from "../views/elements/SearchWarning";
import BaseCard from "../views/right_panel/BaseCard";
import TimelinePanel, { type TimelinePanelEventsInfo } from "./TimelinePanel";
import Spinner from "../views/elements/Spinner";
import { Layout } from "../../settings/enums/Layout";
import RoomContext, { TimelineRenderingType } from "../../contexts/RoomContext";
import Measured from "../views/elements/Measured";
import EmptyState from "../views/right_panel/EmptyState";
import { ScopedRoomContextProvider } from "../../contexts/ScopedRoomContext.tsx";
import { EventPresentationContextProvider } from "../../utils/EventPresentationContextProvider";
import SearchBox from "./SearchBox";
import { FilterTabGroup } from "../views/elements/FilterTabGroup";
import { FilterDropdown, type FilterDropdownOption } from "../views/elements/FilterDropdown";
import AccessibleButton from "../views/elements/AccessibleButton";
import { type RoomPermalinkCreator } from "../../utils/permalinks/Permalinks";
import {
    DEFAULT_FILE_PANEL_FILTERS,
    countUnsearchableFileEvents,
    filterFileEvents,
    getFilePanelFilterStatus,
    getFileSenderOptions,
    hasActiveFileFilters,
    matchesFileFilters,
    type FilePanelCategory,
    type FilePanelFilterState,
} from "../../utils/FilePanelFilters";

const ALL_SENDERS_OPTION_ID = "all";

interface IProps {
    roomId: string;
    onClose: () => void;
    permalinkCreator?: RoomPermalinkCreator;
}

interface IState {
    timelineSet: EventTimelineSet | null;
    narrow: boolean;
    filters: FilePanelFilterState;
    /** TimelinePanel 当前加载到的事件（过滤前），用于发送者选项、结果计数与状态提示。 */
    loadedEvents: MatrixEvent[];
    canBackPaginate: boolean;
    backPaginating: boolean;
    timelineLoading: boolean;
    /** 本机加密索引是否仍缺少该房间的历史（或房间尚未入索引）。 */
    indexIncomplete: boolean;
    /** 清空全部筛选条件时递增，用于重置 SearchBox 的内部输入值。 */
    searchBoxKey: number;
}

/*
 * Component which shows the filtered file using a TimelinePanel
 */
class FilePanel extends React.Component<IProps, IState> {
    public static contextType = RoomContext;
    declare public context: React.ContextType<typeof RoomContext>;

    // This is used to track if a decrypted event was a live event and should be
    // added to the timeline.
    private decryptingEvents = new Set<string>();
    private unmounted = false;
    public noRoom = false;
    private card = createRef<HTMLDivElement>();
    private subscribedIndex: EventIndex | null = null;
    private indexCheckGeneration = 0;

    public state: IState = {
        timelineSet: null,
        narrow: false,
        filters: { ...DEFAULT_FILE_PANEL_FILTERS },
        loadedEvents: [],
        canBackPaginate: false,
        backPaginating: false,
        timelineLoading: false,
        indexIncomplete: false,
        searchBoxKey: 0,
    };

    private onRoomTimeline = (
        ev: MatrixEvent,
        room: Room | undefined,
        toStartOfTimeline: boolean | undefined,
        removed: boolean,
        data: IRoomTimelineData,
    ): void => {
        if (room?.roomId !== this.props.roomId) return;
        if (toStartOfTimeline || !data || !data.liveEvent || ev.isRedacted()) return;

        const client = MatrixClientPeg.safeGet();
        void client.decryptEventIfNeeded(ev);

        if (ev.isBeingDecrypted()) {
            this.decryptingEvents.add(ev.getId()!);
        } else {
            this.addEncryptedLiveEvent(ev);
        }
    };

    private onEventDecrypted = (ev: MatrixEvent, err?: any): void => {
        if (ev.getRoomId() !== this.props.roomId) return;
        const eventId = ev.getId()!;

        if (!this.decryptingEvents.delete(eventId)) return;
        if (err) return;

        this.addEncryptedLiveEvent(ev);
    };

    public addEncryptedLiveEvent(ev: MatrixEvent): void {
        if (!this.state.timelineSet) return;

        const timeline = this.state.timelineSet.getLiveTimeline();
        if (ev.getType() !== "m.room.message") return;
        if (!["m.file", "m.image", "m.video", "m.audio"].includes(ev.getContent().msgtype!)) {
            return;
        }

        if (!this.state.timelineSet.eventIdToTimeline(ev.getId()!)) {
            this.state.timelineSet.addEventToTimeline(ev, timeline, {
                fromCache: false,
                addToState: false,
                toStartOfTimeline: false,
            });
        }
    }

    public async componentDidMount(): Promise<void> {
        const client = MatrixClientPeg.safeGet();

        await this.updateTimelineSet(this.props.roomId);
        if (this.unmounted) return;

        if (!client.isRoomEncrypted(this.props.roomId)) return;

        // The timelineSets filter makes sure that encrypted events that contain
        // URLs never get added to the timeline, even if they are live events.
        // These methods are here to manually listen for such events and add
        // them despite the filter's best efforts.
        //
        // We do this only for encrypted rooms and if an event index exists,
        // this could be made more general in the future or the filter logic
        // could be fixed.
        const eventIndex = EventIndexPeg.get();
        if (eventIndex !== null) {
            this.subscribedIndex = eventIndex;
            eventIndex.on("changedCheckpoint", this.onIndexChanged);
            client.on(RoomEvent.Timeline, this.onRoomTimeline);
            client.on(MatrixEventEvent.Decrypted, this.onEventDecrypted);
        }
    }

    public componentWillUnmount(): void {
        this.unmounted = true;
        this.indexCheckGeneration += 1;
        const client = MatrixClientPeg.get();
        if (client === null) return;

        if (this.subscribedIndex !== null) {
            client.removeListener(RoomEvent.Timeline, this.onRoomTimeline);
            client.removeListener(MatrixEventEvent.Decrypted, this.onEventDecrypted);
            this.subscribedIndex.removeListener("changedCheckpoint", this.onIndexChanged);
            this.subscribedIndex = null;
        }
    }

    private onIndexChanged = (): void => {
        void this.refreshIndexIncomplete();
    };

    private async computeIndexIncomplete(roomId: string): Promise<boolean> {
        const client = MatrixClientPeg.safeGet();
        if (!client.isRoomEncrypted(roomId)) return false;

        const eventIndex = EventIndexPeg.get();
        if (eventIndex === null) return true;

        const { crawlingRooms } = eventIndex.crawlingRooms();
        if (isIndexIncompleteForSearch({ scope: SearchScope.Room, roomId, crawlingRooms })) {
            return true;
        }
        try {
            return (await eventIndex.isRoomIndexed(roomId)) === false;
        } catch (error) {
            logger.warn("Failed to determine whether the room is indexed", error);
            return false;
        }
    }

    private async refreshIndexIncomplete(): Promise<void> {
        const generation = ++this.indexCheckGeneration;
        const incomplete = await this.computeIndexIncomplete(this.props.roomId);
        if (this.unmounted || generation !== this.indexCheckGeneration) return;
        this.setState({ indexIncomplete: incomplete });
    }

    public async fetchFileEventsServer(room: Room): Promise<EventTimelineSet> {
        const client = MatrixClientPeg.safeGet();

        const filter = new Filter(client.getSafeUserId());
        filter.setDefinition({
            room: {
                timeline: {
                    contains_url: true,
                    types: ["m.room.message"],
                },
            },
        });

        filter.filterId = await client.getOrCreateFilter("FILTER_FILES_" + client.credentials.userId, filter);
        return room.getOrCreateFilteredTimelineSet(filter, { includeThreadedEvents: true });
    }

    private onPaginationRequest = (
        timelineWindow: TimelineWindow,
        direction: Direction,
        limit: number,
    ): Promise<boolean> => {
        const client = MatrixClientPeg.safeGet();
        const eventIndex = EventIndexPeg.get();
        const roomId = this.props.roomId;

        const room = client.getRoom(roomId);

        // We override the pagination request for encrypted rooms so that we ask
        // the event index to fulfill the pagination request. Asking the server
        // to paginate won't ever work since the server can't correctly filter
        // out events containing URLs
        if (room && client.isRoomEncrypted(roomId) && eventIndex !== null) {
            return eventIndex.paginateTimelineWindow(room, timelineWindow, direction, limit);
        } else {
            return timelineWindow.paginate(direction, limit);
        }
    };

    private onMeasurement = (narrow: boolean): void => {
        this.setState({ narrow });
    };

    private readonly eventFilter = (event: MatrixEvent): boolean => matchesFileFilters(event, this.state.filters);

    private readonly onTimelineEventsChange = (info: TimelinePanelEventsInfo): void => {
        this.setState({
            loadedEvents: info.loadedEvents,
            canBackPaginate: info.canBackPaginate,
            backPaginating: info.backPaginating,
            timelineLoading: info.timelineLoading,
        });
    };

    private setFilters(patch: Partial<FilePanelFilterState>): void {
        this.setState((prev) => ({ filters: { ...prev.filters, ...patch } }));
    }

    private readonly onSearchChange = (query: string): void => {
        this.setFilters({ query });
    };

    private readonly onSearchCleared = (): void => {
        this.setFilters({ query: "" });
    };

    private readonly onCategoryChange = (category: FilePanelCategory): void => {
        this.setFilters({ category });
    };

    private readonly onFromDateChange = (ev: React.ChangeEvent<HTMLInputElement>): void => {
        this.setFilters({ fromDate: ev.currentTarget.value || null });
    };

    private readonly onToDateChange = (ev: React.ChangeEvent<HTMLInputElement>): void => {
        this.setFilters({ toDate: ev.currentTarget.value || null });
    };

    private readonly onSenderChange = (optionId: string): void => {
        this.setFilters({ senderId: optionId === ALL_SENDERS_OPTION_ID ? null : optionId });
    };

    private readonly clearFilters = (): void => {
        this.setState((prev) => ({
            filters: { ...DEFAULT_FILE_PANEL_FILTERS },
            searchBoxKey: prev.searchBoxKey + 1,
        }));
    };

    public async updateTimelineSet(roomId: string): Promise<void> {
        const client = MatrixClientPeg.safeGet();
        const room = client.getRoom(roomId);
        const eventIndex = EventIndexPeg.get();

        this.noRoom = !room;

        if (room) {
            let timelineSet;

            try {
                timelineSet = await this.fetchFileEventsServer(room);

                // If this room is encrypted the file panel won't be populated
                // correctly since the defined filter doesn't support encrypted
                // events and the server can't check if encrypted events contain
                // URLs.
                //
                // This is where our event index comes into place, we ask the
                // event index to populate the timelineSet for us. This call
                // will add 10 events to the live timeline of the set. More can
                // be requested using pagination.
                if (client.isRoomEncrypted(roomId) && eventIndex !== null) {
                    const timeline = timelineSet.getLiveTimeline();
                    await eventIndex.populateFileTimeline(timelineSet, timeline, room, 10);
                }

                const indexIncomplete = await this.computeIndexIncomplete(roomId);
                if (this.unmounted) return;
                this.setState({ timelineSet: timelineSet, indexIncomplete });
            } catch (error) {
                logger.error("Failed to get or create file panel filter", error);
            }
        } else {
            logger.error("Failed to add filtered timelineSet for FilePanel as no room!");
        }
    }

    private renderFilterBar(
        visibleCount: number,
        loadedCount: number,
        unsearchableCount: number,
        indexIncomplete: boolean,
    ): React.ReactNode {
        const { filters, loadedEvents } = this.state;
        const status = getFilePanelFilterStatus({
            filters,
            loadedCount,
            unsearchableCount,
            canBackPaginate: this.state.canBackPaginate,
            backPaginating: this.state.backPaginating,
            timelineLoading: this.state.timelineLoading,
            indexIncomplete,
        });
        if (!status.showFilterBar) return null;

        const senders = getFileSenderOptions(loadedEvents);
        // 使用 userId 作为稳定 option id，避免列表顺序变化后把筛选绑定到另一位发送者
        const senderOptions: FilterDropdownOption<string>[] = [
            { id: ALL_SENDERS_OPTION_ID, label: _t("file_panel|filter_all_senders") },
            ...senders.map((sender) => ({
                id: sender.userId,
                label: sender.label,
            })),
        ];
        const selectedSenderOptionId =
            filters.senderId !== null && senders.some((sender) => sender.userId === filters.senderId)
                ? filters.senderId
                : ALL_SENDERS_OPTION_ID;

        return (
            <div className="mx_FilePanel_filters">
                <div className="mx_FilePanel_searchRow">
                    <SearchBox
                        key={this.state.searchBoxKey}
                        placeholder={_t("file_panel|search_placeholder")}
                        aria-label={_t("file_panel|search_placeholder")}
                        initialValue={filters.query}
                        onSearch={this.onSearchChange}
                        onCleared={this.onSearchCleared}
                    />
                    {hasActiveFileFilters(filters) && (
                        <AccessibleButton kind="link_inline" onClick={this.clearFilters}>
                            {_t("file_panel|clear_filters")}
                        </AccessibleButton>
                    )}
                </div>
                <FilterTabGroup<FilePanelCategory>
                    name="file-panel-category"
                    aria-label={_t("file_panel|filter_category")}
                    value={filters.category}
                    onFilterChange={this.onCategoryChange}
                    tabs={[
                        { id: "all", label: _t("file_panel|filter_all") },
                        { id: "file", label: _t("file_panel|filter_files") },
                        { id: "image", label: _t("file_panel|filter_images") },
                        { id: "video", label: _t("file_panel|filter_videos") },
                        { id: "audio", label: _t("file_panel|filter_audio") },
                    ]}
                />
                <div className="mx_FilePanel_filterRow">
                    <FilterDropdown
                        id="file-panel-sender-filter"
                        className="mx_FilePanel_senderFilter"
                        label={_t("file_panel|filter_sender")}
                        value={selectedSenderOptionId}
                        options={senderOptions}
                        onOptionChange={this.onSenderChange}
                    />
                    <label className="mx_FilePanel_dateField">
                        <span>{_t("file_panel|filter_from_date")}</span>
                        <input
                            type="date"
                            value={filters.fromDate ?? ""}
                            onChange={this.onFromDateChange}
                            aria-label={_t("file_panel|filter_from_date")}
                        />
                    </label>
                    <label className="mx_FilePanel_dateField">
                        <span>{_t("file_panel|filter_to_date")}</span>
                        <input
                            type="date"
                            value={filters.toDate ?? ""}
                            onChange={this.onToDateChange}
                            aria-label={_t("file_panel|filter_to_date")}
                        />
                    </label>
                </div>
                <div className="mx_FilePanel_filterStatus" role="status">
                    {status.loadingState === "files" && <span>{_t("file_panel|loading_files")}</span>}
                    {status.loadingState === "older_files" && <span>{_t("file_panel|loading_older_files")}</span>}
                    {status.showResultCount && (
                        <span>
                            {status.resultCountFiltered
                                ? _t("file_panel|results_count_filtered", {
                                      shown: visibleCount,
                                      total: loadedCount,
                                      count: loadedCount,
                                  })
                                : _t("file_panel|results_count", { count: loadedCount })}
                        </span>
                    )}
                    {status.showMoreFilesHint && <span>{_t("file_panel|more_files_hint")}</span>}
                    {status.showLoadedOnlyHint && <span>{_t("file_panel|filters_on_loaded_only")}</span>}
                    {status.showIndexIncompleteHint && <span>{_t("file_panel|index_incomplete_hint")}</span>}
                    {status.showUnsearchableHint && (
                        <span>{_t("file_panel|unsearchable_files", { count: unsearchableCount })}</span>
                    )}
                </div>
            </div>
        );
    }

    public render(): React.ReactNode {
        if (MatrixClientPeg.safeGet().isGuest()) {
            return (
                <BaseCard
                    className="mx_FilePanel mx_RoomView_messageListWrapper"
                    onClose={this.props.onClose}
                    header={_t("right_panel|files_button")}
                >
                    <div className="mx_RoomView_empty">
                        {_t(
                            "file_panel|guest_note",
                            {},
                            {
                                a: (sub) => (
                                    <a href="#/register" key="sub">
                                        {sub}
                                    </a>
                                ),
                            },
                        )}
                    </div>
                </BaseCard>
            );
        } else if (this.noRoom) {
            return (
                <BaseCard
                    className="mx_FilePanel mx_RoomView_messageListWrapper"
                    onClose={this.props.onClose}
                    header={_t("right_panel|files_button")}
                >
                    <div className="mx_RoomView_empty">{_t("file_panel|peek_note")}</div>
                </BaseCard>
            );
        }

        // wrap a TimelinePanel with the jump-to-event bits turned off.

        const hasFilters = hasActiveFileFilters(this.state.filters);
        const loadedCount = this.state.loadedEvents.length;
        const visibleCount = filterFileEvents(this.state.loadedEvents, this.state.filters).length;
        const unsearchableCount = countUnsearchableFileEvents(this.state.loadedEvents);
        const isRoomEncrypted = this.noRoom ? false : MatrixClientPeg.safeGet().isRoomEncrypted(this.props.roomId);
        const eventIndex = EventIndexPeg.get();
        const indexIncomplete =
            isRoomEncrypted &&
            eventIndex !== null &&
            (this.state.indexIncomplete || eventIndex.crawlingRooms().crawlingRooms.has(this.props.roomId));
        const encryptedHistoryIncomplete = isRoomEncrypted && (eventIndex === null || indexIncomplete);
        const emptyState = hasFilters ? (
            <div className="mx_FilePanel_noResults">
                <EmptyState
                    Icon={FilesIcon}
                    title={_t("file_panel|no_results_heading")}
                    description={_t("file_panel|no_results_description")}
                />
                <AccessibleButton kind="link_inline" onClick={this.clearFilters}>
                    {_t("file_panel|clear_filters")}
                </AccessibleButton>
            </div>
        ) : encryptedHistoryIncomplete ? (
            <EmptyState
                Icon={FilesIcon}
                title={_t("file_panel|encrypted_empty_heading")}
                description={_t("file_panel|encrypted_empty_description")}
            />
        ) : (
            <EmptyState
                Icon={FilesIcon}
                title={_t("file_panel|empty_heading")}
                description={_t("file_panel|empty_description")}
            />
        );

        if (this.state.timelineSet) {
            return (
                <ScopedRoomContextProvider
                    {...this.context}
                    timelineRenderingType={TimelineRenderingType.File}
                    narrow={this.state.narrow}
                >
                    <BaseCard
                        className="mx_FilePanel"
                        onClose={this.props.onClose}
                        withoutScrollContainer
                        ref={this.card}
                        header={_t("right_panel|files_button")}
                    >
                        <Measured sensor={this.card} onMeasurement={this.onMeasurement} />
                        <SearchWarning isRoomEncrypted={isRoomEncrypted} kind={WarningKind.Files} />
                        {this.renderFilterBar(visibleCount, loadedCount, unsearchableCount, indexIncomplete)}
                        <EventPresentationContextProvider layout={Layout.Group}>
                            <TimelinePanel
                                manageReadReceipts={false}
                                manageReadMarkers={false}
                                timelineSet={this.state.timelineSet}
                                hideThreadedMessages={false}
                                showUrlPreview={false}
                                onPaginationRequest={this.onPaginationRequest}
                                empty={emptyState}
                                layout={Layout.Group}
                                permalinkCreator={this.props.permalinkCreator}
                                eventFilter={this.eventFilter}
                                pauseBackPagination={hasFilters}
                                onEventsChange={this.onTimelineEventsChange}
                            />
                        </EventPresentationContextProvider>
                    </BaseCard>
                </ScopedRoomContextProvider>
            );
        } else {
            return (
                <ScopedRoomContextProvider {...this.context} timelineRenderingType={TimelineRenderingType.File}>
                    <BaseCard
                        className="mx_FilePanel"
                        onClose={this.props.onClose}
                        header={_t("right_panel|files_button")}
                    >
                        <Spinner />
                    </BaseCard>
                </ScopedRoomContextProvider>
            );
        }
    }
}

export default FilePanel;
