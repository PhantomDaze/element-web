/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "test-utils-rtl";

import SearchFiltersPanel from "./SearchFiltersPanel";
import { DEFAULT_SEARCH_FILTERS, type SearchFilters } from "../../../utils/SearchFilters";

function renderPanel(filters: SearchFilters = { ...DEFAULT_SEARCH_FILTERS }) {
    const onChange = vi.fn();
    const result = render(<SearchFiltersPanel filters={filters} onChange={onChange} />);
    return { ...result, onChange };
}

describe("SearchFiltersPanel", () => {
    it("renders accessible controls for sender, message type and date range", () => {
        renderPanel();

        expect(screen.getByRole("group", { name: "Search filters" })).toBeInTheDocument();
        expect(screen.getByLabelText("Sender user ID")).toHaveAttribute("placeholder", "@alice:example.org");
        expect(screen.getByRole("group", { name: "Message type" })).toBeInTheDocument();
        for (const label of ["Text", "Image", "File", "Audio", "Video"]) {
            expect(screen.getByRole("checkbox", { name: label })).toBeInTheDocument();
        }
        expect(screen.getByLabelText("From")).toHaveAttribute("type", "date");
        expect(screen.getByLabelText("To")).toHaveAttribute("type", "date");
        // 说明本地时区边界与本地加密索引限制
        expect(screen.getByText(/local timezone/i)).toBeInTheDocument();
        expect(screen.getByTestId("search-filters-local-index-hint")).toHaveTextContent(
            "Encrypted messages from this device's local index are not filtered",
        );
    });

    it("toggles message types and maps them to msgtype values", () => {
        const { onChange } = renderPanel();

        fireEvent.click(screen.getByRole("checkbox", { name: "Image" }));
        expect(onChange).toHaveBeenCalledWith({
            ...DEFAULT_SEARCH_FILTERS,
            msgtypes: ["m.image"],
        });

        fireEvent.click(screen.getByRole("checkbox", { name: "Text" }));
        expect(onChange).toHaveBeenLastCalledWith({
            ...DEFAULT_SEARCH_FILTERS,
            msgtypes: ["m.text"],
        });
    });

    it("removes a selected message type", () => {
        const { onChange } = renderPanel({
            ...DEFAULT_SEARCH_FILTERS,
            msgtypes: ["m.file", "m.audio"],
        });

        expect(screen.getByRole("checkbox", { name: "File" })).toBeChecked();
        fireEvent.click(screen.getByRole("checkbox", { name: "File" }));
        expect(onChange).toHaveBeenCalledWith({
            ...DEFAULT_SEARCH_FILTERS,
            msgtypes: ["m.audio"],
        });
    });

    it("emits date range changes", () => {
        const { onChange } = renderPanel();

        fireEvent.change(screen.getByLabelText("From"), { target: { value: "2024-05-10" } });
        expect(onChange).toHaveBeenCalledWith({
            ...DEFAULT_SEARCH_FILTERS,
            dateFrom: "2024-05-10",
        });

        fireEvent.change(screen.getByLabelText("To"), { target: { value: "2024-05-12" } });
        expect(onChange).toHaveBeenLastCalledWith({
            ...DEFAULT_SEARCH_FILTERS,
            dateFrom: "2024-05-10",
            dateTo: "2024-05-12",
        });
    });

    it("clears a date when the input is emptied", () => {
        const { onChange } = renderPanel({
            ...DEFAULT_SEARCH_FILTERS,
            dateFrom: "2024-05-10",
        });

        fireEvent.change(screen.getByLabelText("From"), { target: { value: "" } });
        expect(onChange).toHaveBeenCalledWith({
            ...DEFAULT_SEARCH_FILTERS,
            dateFrom: null,
        });
    });

    it("commits the sender user ID immediately on Enter", () => {
        const { onChange } = renderPanel();

        const input = screen.getByLabelText("Sender user ID");
        fireEvent.change(input, { target: { value: "  @alice:example.org  " } });
        fireEvent.keyDown(input, { key: "Enter" });

        expect(onChange).toHaveBeenCalledWith({
            ...DEFAULT_SEARCH_FILTERS,
            sender: "@alice:example.org",
        });
    });

    it("shows an inline error and does not submit an inverted date range", () => {
        const { onChange } = renderPanel();

        fireEvent.change(screen.getByLabelText("From"), { target: { value: "2024-05-10" } });
        expect(onChange).toHaveBeenCalledTimes(1);

        fireEvent.change(screen.getByLabelText("To"), { target: { value: "2024-05-01" } });
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId("search-filter-date-error")).toHaveTextContent(
            "The 'From' date must be on or before the 'To' date.",
        );
        expect(screen.getByLabelText("To")).toHaveAttribute("aria-invalid", "true");

        // 修正为合法范围后重新提交
        fireEvent.change(screen.getByLabelText("To"), { target: { value: "2024-05-12" } });
        expect(onChange).toHaveBeenCalledTimes(2);
        expect(onChange).toHaveBeenLastCalledWith({
            ...DEFAULT_SEARCH_FILTERS,
            dateFrom: "2024-05-10",
            dateTo: "2024-05-12",
        });
        expect(screen.queryByTestId("search-filter-date-error")).not.toBeInTheDocument();
    });

    it("shows an inline error and does not submit an invalid sender user ID", () => {
        const { onChange } = renderPanel();

        const input = screen.getByLabelText("Sender user ID");
        fireEvent.change(input, { target: { value: "@alice" } });
        expect(screen.getByTestId("search-filter-sender-error")).toHaveTextContent(
            "Enter a full Matrix user ID, for example @alice:example.org.",
        );
        fireEvent.keyDown(input, { key: "Enter" });
        fireEvent.blur(input);
        expect(onChange).not.toHaveBeenCalled();

        fireEvent.change(input, { target: { value: "@alice:example.org" } });
        expect(screen.queryByTestId("search-filter-sender-error")).not.toBeInTheDocument();
        fireEvent.keyDown(input, { key: "Enter" });
        expect(onChange).toHaveBeenCalledWith({
            ...DEFAULT_SEARCH_FILTERS,
            sender: "@alice:example.org",
        });
    });

    it("cancels a pending sender debounce when filters are cleared externally", () => {
        vi.useFakeTimers();
        try {
            const onChange = vi.fn();
            const initialFilters: SearchFilters = { ...DEFAULT_SEARCH_FILTERS, msgtypes: ["m.text"] };
            const { rerender } = render(<SearchFiltersPanel filters={initialFilters} onChange={onChange} />);

            const input = screen.getByLabelText("Sender user ID");
            fireEvent.change(input, { target: { value: "@alice:example.org" } });
            expect(onChange).not.toHaveBeenCalled();

            // 模拟点击 Clear filters：外部把筛选重置为默认值（sender 原本就是 ""）
            rerender(<SearchFiltersPanel filters={{ ...DEFAULT_SEARCH_FILTERS }} onChange={onChange} />);
            expect(input).toHaveValue("");

            act(() => {
                vi.advanceTimersByTime(400);
            });
            expect(onChange).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("debounces sender user ID changes", async () => {
        const { onChange } = renderPanel();

        const input = screen.getByLabelText("Sender user ID");
        fireEvent.change(input, { target: { value: "@alice:example.org" } });
        expect(onChange).not.toHaveBeenCalled();

        await waitFor(
            () =>
                expect(onChange).toHaveBeenCalledWith({
                    ...DEFAULT_SEARCH_FILTERS,
                    sender: "@alice:example.org",
                }),
            { timeout: 1000 },
        );
    });
});
