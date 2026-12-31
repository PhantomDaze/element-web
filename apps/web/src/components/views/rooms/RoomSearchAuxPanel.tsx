/*
Copyright 2024 New Vector Ltd.
Copyright 2024 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useId, useState } from "react";
import SearchIcon from "@vector-im/compound-design-tokens/assets/web/icons/search";
import CloseIcon from "@vector-im/compound-design-tokens/assets/web/icons/close";
import { IconButton, Link } from "@vector-im/compound-web";

import { _t } from "../../../languageHandler";
import { PosthogScreenTracker } from "../../../PosthogTrackers";
import SearchWarning, { WarningKind } from "../elements/SearchWarning";
import { type SearchInfo, SearchScope } from "../../../Searching";
import InlineSpinner from "../elements/InlineSpinner";
import AccessibleButton from "../elements/AccessibleButton";
import SearchFiltersPanel from "./SearchFiltersPanel";
import {
    createDefaultSearchFilters,
    DEFAULT_SEARCH_FILTERS,
    getActiveSearchFilterCount,
    getSearchMsgTypeLabelKey,
    hasActiveSearchFilters,
    type SearchFilters,
} from "../../../utils/SearchFilters";

interface Props {
    searchInfo?: SearchInfo;
    isRoomEncrypted: boolean;
    onSearchScopeChange(this: void, scope: SearchScope): void;
    onCancelClick(this: void): void;
    /** 当前搜索筛选条件；未提供时使用默认（未筛选）状态。 */
    filters?: SearchFilters;
    /** 筛选条件变化回调；未提供时不显示筛选控件。 */
    onFiltersChange?: (filters: SearchFilters) => void;
}

const RoomSearchAuxPanel: React.FC<Props> = ({
    searchInfo,
    isRoomEncrypted,
    onSearchScopeChange,
    onCancelClick,
    filters: filtersProp,
    onFiltersChange,
}) => {
    const scope = searchInfo?.scope ?? SearchScope.Room;
    const filters = filtersProp ?? DEFAULT_SEARCH_FILTERS;
    const [filtersOpen, setFiltersOpen] = useState(false);
    const showFilters = onFiltersChange !== undefined;
    const activeFilterCount = getActiveSearchFilterCount(filters);
    const hasActiveFilters = hasActiveSearchFilters(filters);
    const filtersPanelId = useId();

    const clearFilters = (): void => {
        onFiltersChange?.(createDefaultSearchFilters());
    };

    const renderActiveFilters = (): JSX.Element | null => {
        if (!hasActiveFilters) return null;
        const chips: string[] = [];
        const sender = filters.sender.trim();
        if (sender !== "") {
            chips.push(_t("room|search|active_filter_sender", { sender }));
        }
        for (const msgtype of filters.msgtypes) {
            chips.push(_t(getSearchMsgTypeLabelKey(msgtype)));
        }
        if (filters.dateFrom !== null) {
            chips.push(_t("room|search|active_filter_from_date", { date: filters.dateFrom }));
        }
        if (filters.dateTo !== null) {
            chips.push(_t("room|search|active_filter_to_date", { date: filters.dateTo }));
        }

        return (
            <div className="mx_RoomSearchAuxPanel_activeFilters" data-testid="search-active-filters">
                <span className="mx_RoomSearchAuxPanel_activeFiltersLabel">
                    {_t("room|search|active_filters_label")}
                </span>
                {chips.map((chip) => (
                    <span key={chip} className="mx_RoomSearchAuxPanel_filterChip">
                        {chip}
                    </span>
                ))}
                <AccessibleButton kind="link_inline" onClick={clearFilters}>
                    {_t("room|search|clear_filters")}
                </AccessibleButton>
            </div>
        );
    };

    return (
        <>
            <PosthogScreenTracker screenName="RoomSearch" />
            <div className="mx_RoomSearchAuxPanel">
                <div className="mx_RoomSearchAuxPanel_row">
                    <div className="mx_RoomSearchAuxPanel_summary">
                        <SearchIcon width="24px" height="24px" />
                        <div className="mx_RoomSearchAuxPanel_summary_text">
                            {searchInfo?.localResultsUnfiltered ? (
                                // 本地加密索引结果不受筛选影响，不能用混合 count 冒充筛选后的总数
                                _t(
                                    "room|search|summary_local_unfiltered",
                                    {},
                                    { query: () => <strong>{searchInfo.term}</strong> },
                                )
                            ) : searchInfo?.count !== undefined ? (
                                _t(
                                    "room|search|summary",
                                    { count: searchInfo.count },
                                    { query: () => <strong>{searchInfo.term}</strong> },
                                )
                            ) : searchInfo?.error !== undefined ? null : ( // 错误由结果区域统一展示，避免与 aux 面板重复显示
                                <InlineSpinner />
                            )}
                            <SearchWarning
                                kind={WarningKind.Search}
                                isRoomEncrypted={isRoomEncrypted}
                                showLogo={false}
                                scope={scope}
                                roomId={searchInfo?.roomId}
                            />
                        </div>
                    </div>
                    <div className="mx_RoomSearchAuxPanel_buttons">
                        {showFilters && (
                            <AccessibleButton
                                kind="link_inline"
                                aria-expanded={filtersOpen}
                                aria-controls={filtersOpen ? filtersPanelId : undefined}
                                onClick={() => setFiltersOpen((open) => !open)}
                            >
                                {activeFilterCount > 0
                                    ? _t("room|search|filters_button_active", { count: activeFilterCount })
                                    : _t("room|search|filters_button")}
                            </AccessibleButton>
                        )}
                        <Link
                            onClick={() =>
                                onSearchScopeChange(scope === SearchScope.Room ? SearchScope.All : SearchScope.Room)
                            }
                            kind="primary"
                        >
                            {scope === SearchScope.All
                                ? _t("room|search|this_room_button")
                                : _t("room|search|all_rooms_button")}
                        </Link>
                        <IconButton
                            onClick={onCancelClick}
                            destructive
                            tooltip={_t("action|cancel")}
                            aria-label={_t("action|cancel")}
                        >
                            <CloseIcon width="20px" height="20px" />
                        </IconButton>
                    </div>
                </div>
                {showFilters && filtersOpen && (
                    <SearchFiltersPanel id={filtersPanelId} filters={filters} onChange={onFiltersChange} />
                )}
                {renderActiveFilters()}
            </div>
        </>
    );
};

export default RoomSearchAuxPanel;
