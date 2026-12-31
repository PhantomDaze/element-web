/*
Copyright 2024 New Vector Ltd.
Copyright 2024 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen } from "test-utils-rtl";

import RoomSearchAuxPanel from "./RoomSearchAuxPanel";
import { SearchScope } from "../../../Searching";
import { DEFAULT_SEARCH_FILTERS, type SearchFilters } from "../../../utils/SearchFilters";

describe("RoomSearchAuxPanel", () => {
    it("should render the count of results", () => {
        render(
            <RoomSearchAuxPanel
                searchInfo={{
                    searchId: 1234,
                    count: 5,
                    term: "abcd",
                    scope: SearchScope.Room,
                    promise: new Promise(() => {}),
                }}
                isRoomEncrypted={false}
                onSearchScopeChange={vi.fn()}
                onCancelClick={vi.fn()}
            />,
        );

        expect(screen.getByText("5 results found for", { exact: false })).toHaveTextContent(
            "5 results found for “abcd”",
        );
    });

    it("should allow the user to toggle to all rooms search", async () => {
        const onSearchScopeChange = vi.fn();

        render(
            <RoomSearchAuxPanel
                isRoomEncrypted={false}
                onSearchScopeChange={onSearchScopeChange}
                onCancelClick={vi.fn()}
            />,
        );

        screen.getByText("Search all rooms").click();
        expect(onSearchScopeChange).toHaveBeenCalledWith(SearchScope.All);
    });

    it("should allow the user to toggle back to room-specific search", async () => {
        const onSearchScopeChange = vi.fn();

        render(
            <RoomSearchAuxPanel
                searchInfo={{
                    searchId: 1234,
                    term: "abcd",
                    scope: SearchScope.All,
                    promise: new Promise(() => {}),
                }}
                isRoomEncrypted={false}
                onSearchScopeChange={onSearchScopeChange}
                onCancelClick={vi.fn()}
            />,
        );

        screen.getByText("Search this room").click();
        expect(onSearchScopeChange).toHaveBeenCalledWith(SearchScope.Room);
    });

    it("should allow the user to cancel a search", async () => {
        const onCancelClick = vi.fn();

        render(
            <RoomSearchAuxPanel isRoomEncrypted={false} onSearchScopeChange={vi.fn()} onCancelClick={onCancelClick} />,
        );

        screen.getByRole("button", { name: "Cancel" }).click();
        expect(onCancelClick).toHaveBeenCalled();
    });

    it("shows active filters and lets the user clear them all", () => {
        const onFiltersChange = vi.fn();
        const filters = {
            ...DEFAULT_SEARCH_FILTERS,
            sender: "@alice:example.org",
            msgtypes: ["m.text" as const, "m.image" as const],
            dateFrom: "2024-05-10",
        };

        render(
            <RoomSearchAuxPanel
                searchInfo={{
                    searchId: 1234,
                    term: "abcd",
                    scope: SearchScope.Room,
                    promise: new Promise(() => {}),
                }}
                isRoomEncrypted={false}
                onSearchScopeChange={vi.fn()}
                onCancelClick={vi.fn()}
                filters={filters}
                onFiltersChange={onFiltersChange}
            />,
        );

        const active = screen.getByTestId("search-active-filters");
        expect(active).toHaveTextContent("Active filters:");
        expect(active).toHaveTextContent("Sender: @alice:example.org");
        expect(active).toHaveTextContent("Text");
        expect(active).toHaveTextContent("Image");
        expect(active).toHaveTextContent("From 2024-05-10");

        fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
        expect(onFiltersChange).toHaveBeenCalledWith({ ...DEFAULT_SEARCH_FILTERS });
    });

    it("toggles the filter panel and reflects the active filter count", () => {
        const onFiltersChange = vi.fn();
        render(
            <RoomSearchAuxPanel
                searchInfo={{
                    searchId: 1234,
                    term: "abcd",
                    scope: SearchScope.Room,
                    promise: new Promise(() => {}),
                }}
                isRoomEncrypted={false}
                onSearchScopeChange={vi.fn()}
                onCancelClick={vi.fn()}
                filters={{
                    ...DEFAULT_SEARCH_FILTERS,
                    sender: "@alice:example.org",
                    msgtypes: ["m.text"],
                    dateFrom: "2024-05-10",
                    dateTo: "2024-05-12",
                }}
                onFiltersChange={onFiltersChange}
            />,
        );

        const toggle = screen.getByRole("button", { name: "Filters (4)" });
        expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect(screen.queryByRole("group", { name: "Search filters" })).not.toBeInTheDocument();

        expect(toggle).not.toHaveAttribute("aria-controls");
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute("aria-expanded", "true");
        const panel = screen.getByRole("group", { name: "Search filters" });
        expect(panel).toBeInTheDocument();
        // aria-controls 只在面板挂载后指向实际存在的面板
        expect(toggle).toHaveAttribute("aria-controls", panel.id);
    });

    it("does not duplicate search errors that the results panel displays", () => {
        render(
            <RoomSearchAuxPanel
                searchInfo={{
                    searchId: 1234,
                    term: "abcd",
                    scope: SearchScope.Room,
                    promise: new Promise(() => {}),
                    error: { errcode: "M_INVALID_PARAM", message: "Invalid filter" } as unknown as Error,
                }}
                isRoomEncrypted={false}
                onSearchScopeChange={vi.fn()}
                onCancelClick={vi.fn()}
            />,
        );

        expect(
            screen.queryByText(
                "The search filter is invalid. Check the sender user ID and date range, then try again.",
            ),
        ).not.toBeInTheDocument();
        expect(screen.queryByText("Invalid filter")).not.toBeInTheDocument();
    });

    it("keeps showing the result count when a pagination error is present", () => {
        render(
            <RoomSearchAuxPanel
                searchInfo={{
                    searchId: 1234,
                    term: "abcd",
                    scope: SearchScope.Room,
                    promise: new Promise(() => {}),
                    count: 5,
                    error: new Error("Pagination failed"),
                }}
                isRoomEncrypted={false}
                onSearchScopeChange={vi.fn()}
                onCancelClick={vi.fn()}
            />,
        );

        expect(screen.getByText("5 results found for", { exact: false })).toHaveTextContent(
            "5 results found for “abcd”",
        );
        expect(screen.queryByText("Pagination failed")).not.toBeInTheDocument();
    });

    it("qualifies the count when local encrypted results are not filtered", () => {
        const { container } = render(
            <RoomSearchAuxPanel
                searchInfo={{
                    searchId: 1234,
                    term: "abcd",
                    scope: SearchScope.All,
                    promise: new Promise(() => {}),
                    count: 7,
                    localResultsUnfiltered: true,
                }}
                isRoomEncrypted={false}
                onSearchScopeChange={vi.fn()}
                onCancelClick={vi.fn()}
                filters={{ ...DEFAULT_SEARCH_FILTERS, msgtypes: ["m.text"] }}
                onFiltersChange={vi.fn()}
            />,
        );

        expect(screen.queryByText(/7 results found/)).not.toBeInTheDocument();
        expect(container.querySelector(".mx_RoomSearchAuxPanel_summary_text")).toHaveTextContent(
            "Results for “abcd” (filters don't apply to local encrypted results)",
        );
    });

    it("cancels a pending sender debounce when Clear filters is clicked", () => {
        vi.useFakeTimers();
        try {
            const ControlledPanel: React.FC = () => {
                const [filters, setFilters] = React.useState<SearchFilters>({
                    ...DEFAULT_SEARCH_FILTERS,
                    msgtypes: ["m.text"],
                });
                return (
                    <RoomSearchAuxPanel
                        searchInfo={{
                            searchId: 1234,
                            term: "abcd",
                            scope: SearchScope.Room,
                            promise: new Promise(() => {}),
                        }}
                        isRoomEncrypted={false}
                        onSearchScopeChange={vi.fn()}
                        onCancelClick={vi.fn()}
                        filters={filters}
                        onFiltersChange={setFilters}
                    />
                );
            };
            render(<ControlledPanel />);

            fireEvent.click(screen.getByRole("button", { name: "Filters (1)" }));
            const input = screen.getByLabelText("Sender user ID");
            fireEvent.change(input, { target: { value: "@alice:example.org" } });

            fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
            expect(screen.queryByTestId("search-active-filters")).not.toBeInTheDocument();
            expect(input).toHaveValue("");

            act(() => {
                vi.advanceTimersByTime(400);
            });
            // 旧的防抖定时器不能把发送者写回
            expect(screen.queryByTestId("search-active-filters")).not.toBeInTheDocument();
            expect(input).toHaveValue("");
        } finally {
            vi.useRealTimers();
        }
    });

    it("generates unique DOM ids for multiple panels", () => {
        render(
            <>
                <RoomSearchAuxPanel
                    isRoomEncrypted={false}
                    onSearchScopeChange={vi.fn()}
                    onCancelClick={vi.fn()}
                    onFiltersChange={vi.fn()}
                />
                <RoomSearchAuxPanel
                    isRoomEncrypted={false}
                    onSearchScopeChange={vi.fn()}
                    onCancelClick={vi.fn()}
                    onFiltersChange={vi.fn()}
                />
            </>,
        );

        const toggles = screen.getAllByRole("button", { name: "Filters" });
        fireEvent.click(toggles[0]);
        fireEvent.click(toggles[1]);
        const panels = screen.getAllByRole("group", { name: "Search filters" });
        expect(panels).toHaveLength(2);
        expect(panels[0].id).not.toBe(panels[1].id);
        expect(toggles[0]).toHaveAttribute("aria-controls", panels[0].id);
        expect(toggles[1]).toHaveAttribute("aria-controls", panels[1].id);
    });
});
