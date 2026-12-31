/*
Copyright 2024 New Vector Ltd.
Copyright 2024 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach } from "vitest";
import React from "react";
import {
    EventStatus,
    EventTimelineSet,
    Filter,
    type MatrixClient,
    type MatrixEvent,
    PendingEventOrdering,
    Room,
    RoomEvent,
    THREAD_RELATION_TYPE,
} from "matrix-js-sdk/src/matrix";
import { screen, render, waitFor, fireEvent } from "test-utils-rtl";
import { clientAndSDKContextRenderOptions, mkEvent, stubClient } from "test-utils";

import FilePanel from "./FilePanel";
import { MatrixClientPeg } from "../../MatrixClientPeg";
import EventIndexPeg from "../../indexing/EventIndexPeg";
import type EventIndex from "../../indexing/EventIndex";
import { SDKContextClass } from "../../contexts/SDKContextClass.ts";
import dis from "../../dispatcher/dispatcher";
import { Action } from "../../dispatcher/actions";

vi.mock("matrix-js-sdk/src/matrix", async () => ({
    ...(await vi.importActual("matrix-js-sdk/src/matrix")),
    TimelineWindow: vi.fn().mockImplementation(function () {
        return {
            load: vi.fn().mockResolvedValue(null),
            getEvents: vi.fn().mockReturnValue([]),
            canPaginate: vi.fn().mockReturnValue(false),
        };
    }),
}));

describe("FilePanel", () => {
    beforeEach(() => {
        stubClient();
    });

    it("renders empty state", async () => {
        const cli = MatrixClientPeg.safeGet();
        const room = new Room("!room:server", cli, cli.getSafeUserId(), {
            pendingEventOrdering: PendingEventOrdering.Detached,
        });
        const timelineSet = new EventTimelineSet(room);
        room.getOrCreateFilteredTimelineSet = vi.fn().mockReturnValue(timelineSet);
        vi.mocked(cli.getRoom).mockReturnValue(room);

        const { asFragment } = render(
            <FilePanel roomId={room.roomId} onClose={vi.fn()} />,
            clientAndSDKContextRenderOptions(cli, SDKContextClass.instance),
        );
        await waitFor(() => {
            expect(screen.getByText("No files in this room")).toBeInTheDocument();
        });
        expect(asFragment()).toMatchSnapshot();
    });

    it("does not show a pending message that its filter rejects", async () => {
        const cli = MatrixClientPeg.safeGet();
        const room = new Room("!room:server", cli, cli.getSafeUserId(), {
            pendingEventOrdering: PendingEventOrdering.Detached,
        });

        const filter = new Filter(cli.getSafeUserId());
        filter.setDefinition({ room: { timeline: { contains_url: true, types: ["m.room.message"] } } });
        const timelineSet = new EventTimelineSet(room, { filter });
        room.getOrCreateFilteredTimelineSet = vi.fn().mockReturnValue(timelineSet);
        vi.mocked(cli.getRoom).mockReturnValue(room);

        // A text message being sent carries no url, so the file filter rejects it. It is still one of
        // the room's pending events, which the panel is handed in full.
        const pending = mkEvent({
            event: true,
            type: "m.room.message",
            user: cli.getSafeUserId(),
            room: room.roomId,
            content: { msgtype: "m.text", body: "a message being sent" },
        });
        pending.setStatus(EventStatus.SENDING);
        room.addPendingEvent(pending, "txn-text");

        render(
            <FilePanel roomId={room.roomId} onClose={vi.fn()} />,
            clientAndSDKContextRenderOptions(cli, SDKContextClass.instance),
        );
        await screen.findByText("No files in this room");

        expect(screen.queryByText("a message being sent")).not.toBeInTheDocument();
    });

    describe("files sent in threads", () => {
        const mkFile = (room: Room, body: string, threadRootId?: string): MatrixEvent =>
            mkEvent({
                event: true,
                type: "m.room.message",
                user: "@other:server",
                room: room.roomId,
                content: {
                    msgtype: "m.file",
                    body,
                    url: `mxc://server/${body}`,
                    ...(threadRootId && {
                        "m.relates_to": { rel_type: THREAD_RELATION_TYPE.name, event_id: threadRootId },
                    }),
                },
            });

        let cli: MatrixClient;
        let room: Room;

        beforeEach(() => {
            cli = MatrixClientPeg.safeGet();
            vi.mocked(cli.supportsThreads).mockReturnValue(true);
            room = new Room("!room:server", cli, cli.getSafeUserId(), {
                pendingEventOrdering: PendingEventOrdering.Detached,
            });
            vi.mocked(cli.getRoom).mockReturnValue(room);
        });

        it("creates a timeline set which includes events sent in threads", async () => {
            const spy = vi.spyOn(room, "getOrCreateFilteredTimelineSet");

            render(
                <FilePanel roomId={room.roomId} onClose={vi.fn()} />,
                clientAndSDKContextRenderOptions(cli, SDKContextClass.instance),
            );
            await screen.findByText("No files in this room");

            expect(spy).toHaveBeenCalledWith(expect.any(Filter), { includeThreadedEvents: true });
            expect(spy.mock.results[0].value.includeThreadedEvents).toBe(true);
        });

        it("shows a file being sent in a thread", async () => {
            const root = mkFile(room, "root.pdf");
            await room.addLiveEvents([root], { addToState: false });

            const pending = mkFile(room, "thread-file.pdf", root.getId());
            pending.setStatus(EventStatus.SENDING);
            room.addPendingEvent(pending, "txn-thread-file");

            render(
                <FilePanel roomId={room.roomId} onClose={vi.fn()} />,
                clientAndSDKContextRenderOptions(cli, SDKContextClass.instance),
            );

            await expect(screen.findByText("thread-file.pdf")).resolves.toBeInTheDocument();
        });

        it("adds a decrypted file sent in a thread", async () => {
            const timelineSet = room.getOrCreateFilteredTimelineSet(new Filter(cli.getSafeUserId(), "files"), {
                includeThreadedEvents: true,
            });
            vi.spyOn(room, "getOrCreateFilteredTimelineSet").mockReturnValue(timelineSet);

            let filePanel: FilePanel | null = null;
            render(
                <FilePanel
                    roomId={room.roomId}
                    onClose={vi.fn()}
                    ref={(ref) => {
                        filePanel = ref;
                    }}
                />,
                clientAndSDKContextRenderOptions(cli, SDKContextClass.instance),
            );
            await screen.findByText("No files in this room");

            const root = mkFile(room, "root.pdf");
            await room.addLiveEvents([root], { addToState: false });
            const threadFile = mkFile(room, "thread-file.pdf", root.getId());
            filePanel!.addEncryptedLiveEvent(threadFile);

            expect(timelineSet.getLiveTimeline().getEvents()).toContain(threadFile);
        });
    });

    it("does not claim an encrypted room has no files when the room is not indexed yet", async () => {
        const cli = MatrixClientPeg.safeGet();
        vi.mocked(cli.isRoomEncrypted).mockReturnValue(true);
        const fakeIndex = {
            crawlingRooms: () => ({ crawlingRooms: new Set<string>(), totalRooms: new Set<string>() }),
            isRoomIndexed: vi.fn().mockResolvedValue(false),
            populateFileTimeline: vi.fn().mockResolvedValue(undefined),
            on: vi.fn(),
            removeListener: vi.fn(),
        };
        const eventIndexSpy = vi.spyOn(EventIndexPeg, "get").mockReturnValue(fakeIndex as unknown as EventIndex);

        const room = new Room("!room:server", cli, cli.getSafeUserId(), {
            pendingEventOrdering: PendingEventOrdering.Detached,
        });
        const timelineSet = new EventTimelineSet(room);
        room.getOrCreateFilteredTimelineSet = vi.fn().mockReturnValue(timelineSet);
        vi.mocked(cli.getRoom).mockReturnValue(room);

        try {
            render(
                <FilePanel roomId={room.roomId} onClose={vi.fn()} />,
                clientAndSDKContextRenderOptions(cli, SDKContextClass.instance),
            );
            await screen.findByText("No files can be shown yet");
            expect(screen.queryByText("No files in this room")).not.toBeInTheDocument();
            expect(fakeIndex.isRoomIndexed).toHaveBeenCalledWith(room.roomId);
        } finally {
            eventIndexSpy.mockRestore();
            vi.mocked(cli.isRoomEncrypted).mockReturnValue(false);
        }
    });

    it("does not claim an encrypted room has no files when local encrypted indexing is unavailable", async () => {
        const cli = MatrixClientPeg.safeGet();
        vi.mocked(cli.isRoomEncrypted).mockReturnValue(true);
        const eventIndexSpy = vi.spyOn(EventIndexPeg, "get").mockReturnValue(null);

        const room = new Room("!room:server", cli, cli.getSafeUserId(), {
            pendingEventOrdering: PendingEventOrdering.Detached,
        });
        const timelineSet = new EventTimelineSet(room);
        room.getOrCreateFilteredTimelineSet = vi.fn().mockReturnValue(timelineSet);
        vi.mocked(cli.getRoom).mockReturnValue(room);

        try {
            render(
                <FilePanel roomId={room.roomId} onClose={vi.fn()} />,
                clientAndSDKContextRenderOptions(cli, SDKContextClass.instance),
            );
            await screen.findByText("No files can be shown yet");
            expect(screen.queryByText("No files in this room")).not.toBeInTheDocument();
        } finally {
            eventIndexSpy.mockRestore();
            vi.mocked(cli.isRoomEncrypted).mockReturnValue(false);
        }
    });

    describe("local filtering", () => {
        let cli: MatrixClient;
        let room: Room;
        let timelineSet: EventTimelineSet;

        const makeFileEvent = (
            body: string,
            {
                msgtype = "m.file",
                sender = "@alice:server",
                ts = new Date(2024, 4, 10, 12, 0, 0).getTime(),
            }: { msgtype?: string; sender?: string; ts?: number } = {},
        ): MatrixEvent =>
            mkEvent({
                event: true,
                type: "m.room.message",
                user: sender,
                room: room.roomId,
                ts,
                content: {
                    msgtype,
                    body,
                    url: `mxc://server/${encodeURIComponent(body)}`,
                },
            });

        const addPendingFile = (
            body: string,
            options?: { msgtype?: string; sender?: string; ts?: number },
        ): MatrixEvent => {
            const event = makeFileEvent(body, options);
            event.setStatus(EventStatus.SENDING);
            room.addPendingEvent(event, `txn-${body}`);
            return event;
        };

        const renderPanel = () =>
            render(
                <FilePanel roomId={room.roomId} onClose={vi.fn()} />,
                clientAndSDKContextRenderOptions(cli, SDKContextClass.instance),
            );

        beforeEach(() => {
            cli = MatrixClientPeg.safeGet();
            room = new Room("!room:server", cli, cli.getSafeUserId(), {
                pendingEventOrdering: PendingEventOrdering.Detached,
            });
            timelineSet = new EventTimelineSet(room);
            room.getOrCreateFilteredTimelineSet = vi.fn().mockReturnValue(timelineSet);
            vi.mocked(cli.getRoom).mockReturnValue(room);
        });

        it("filters loaded files by file name case-insensitively and shows result counts", async () => {
            addPendingFile("Report.PDF");
            addPendingFile("holiday.png", { msgtype: "m.image", sender: "@bob:server" });
            const { container } = renderPanel();

            await screen.findByText("Report.PDF");
            expect(screen.getByText("2 loaded files")).toBeInTheDocument();

            const search = screen.getByPlaceholderText("Search file names");
            fireEvent.change(search, { target: { value: "  report " } });

            await waitFor(() => expect(screen.getByText("Showing 1 of 2 loaded files")).toBeInTheDocument());
            expect(screen.getByText("Report.PDF")).toBeInTheDocument();

            const clearSearch = container.querySelector(".mx_SearchBox_closeButton");
            expect(clearSearch).not.toBeNull();
            fireEvent.click(clearSearch!);

            expect(await screen.findByText("2 loaded files")).toBeInTheDocument();
            expect(screen.getByText("Report.PDF")).toBeInTheDocument();
        });

        it("filters by file type category", async () => {
            addPendingFile("Report.PDF");
            addPendingFile("holiday.png", { msgtype: "m.image" });
            addPendingFile("clip.mp4", { msgtype: "m.video" });
            renderPanel();

            await screen.findByText("Report.PDF");
            fireEvent.click(screen.getByText("Images"));

            await waitFor(() => expect(screen.getByText("Showing 1 of 3 loaded files")).toBeInTheDocument());
            expect(screen.queryByText("Report.PDF")).not.toBeInTheDocument();
        });

        it("filters by sender", async () => {
            addPendingFile("alice.pdf", { sender: "@alice:server" });
            addPendingFile("bob.pdf", { sender: "@bob:server" });
            renderPanel();

            await screen.findByText("alice.pdf");
            fireEvent.click(screen.getByRole("button", { name: "Sender" }));
            fireEvent.click(screen.getByRole("option", { name: /@bob:server/ }));

            await waitFor(() => expect(screen.queryByText("alice.pdf")).not.toBeInTheDocument());
            expect(screen.getByText("bob.pdf")).toBeInTheDocument();
            expect(screen.getByText("Showing 1 of 2 loaded files")).toBeInTheDocument();
        });

        it("uses stable sender userIds as filter option ids", async () => {
            addPendingFile("alice.pdf", { sender: "@alice:server" });
            addPendingFile("bob.pdf", { sender: "@bob:server" });
            renderPanel();

            await screen.findByText("alice.pdf");
            fireEvent.click(screen.getByRole("button", { name: "Sender" }));
            const bobOption = screen.getByTestId("filter-option-@bob:server");
            expect(bobOption).toBeInTheDocument();
            fireEvent.click(bobOption);

            await waitFor(() => expect(screen.queryByText("alice.pdf")).not.toBeInTheDocument());
            expect(screen.getByText("bob.pdf")).toBeInTheDocument();
            expect(screen.getByText("Showing 1 of 2 loaded files")).toBeInTheDocument();
        });

        it("filters by local date range", async () => {
            addPendingFile("old.pdf", { ts: new Date(2024, 4, 1, 12, 0, 0).getTime() });
            addPendingFile("recent.pdf", { ts: new Date(2024, 4, 10, 12, 0, 0).getTime() });
            renderPanel();

            await screen.findByText("old.pdf");
            fireEvent.change(screen.getByLabelText("From"), { target: { value: "2024-05-05" } });

            await waitFor(() => expect(screen.queryByText("old.pdf")).not.toBeInTheDocument());
            expect(screen.getByText("recent.pdf")).toBeInTheDocument();
            expect(screen.getByText("Showing 1 of 2 loaded files")).toBeInTheDocument();

            fireEvent.change(screen.getByLabelText("To"), { target: { value: "2024-05-05" } });
            await screen.findByText("No matching files");
            expect(screen.queryByText("recent.pdf")).not.toBeInTheDocument();
        });

        it("combines filters and shows an honest empty state that can be cleared", async () => {
            addPendingFile("Report.PDF", { sender: "@alice:server" });
            addPendingFile("holiday.png", { msgtype: "m.image", sender: "@bob:server" });
            renderPanel();

            await screen.findByText("Report.PDF");
            fireEvent.change(screen.getByPlaceholderText("Search file names"), { target: { value: "holiday" } });
            fireEvent.click(screen.getByTestId("filter-tab-file-panel-category-file"));

            await screen.findByText("No matching files");
            expect(screen.getByText("Try changing or clearing your filters.")).toBeInTheDocument();

            const clearButtons = screen.getAllByText("Clear filters");
            fireEvent.click(clearButtons[0]);
            await screen.findByText("Report.PDF");
            expect(screen.getByText("2 loaded files")).toBeInTheDocument();
            expect(screen.getByPlaceholderText("Search file names")).toHaveValue("");
        });

        it("jumps to the original message when the file entry permalink is clicked", async () => {
            const event = addPendingFile("Report.PDF");
            const dispatchSpy = vi.spyOn(dis, "dispatch").mockImplementation(() => {});
            const { container } = renderPanel();

            await screen.findByText("Report.PDF");
            const permalink = container.querySelector('[data-testid="event-tile-slot-sender"]')?.closest("a");
            expect(permalink).not.toBeNull();

            fireEvent.click(permalink!);
            expect(dispatchSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    action: Action.ViewRoom,
                    event_id: event.getId(),
                    highlighted: true,
                    room_id: room.roomId,
                }),
            );
        });
    });

    describe("addEncryptedLiveEvent", () => {
        it("should add file msgtype event to filtered timelineSet", async () => {
            const cli = MatrixClientPeg.safeGet();
            const room = new Room("!room:server", cli, cli.getSafeUserId(), {
                pendingEventOrdering: PendingEventOrdering.Detached,
            });
            cli.reEmitter.reEmit(room, [RoomEvent.Timeline]);
            const timelineSet = new EventTimelineSet(room);
            room.getOrCreateFilteredTimelineSet = vi.fn().mockReturnValue(timelineSet);
            vi.mocked(cli.getRoom).mockReturnValue(room);

            let filePanel: FilePanel | null;
            render(
                <FilePanel
                    roomId={room.roomId}
                    onClose={vi.fn()}
                    ref={(ref) => {
                        filePanel = ref;
                    }}
                />,
                clientAndSDKContextRenderOptions(cli, SDKContextClass.instance),
            );
            await screen.findByText("No files in this room");

            const event = mkEvent({
                type: "m.room.message",
                user: cli.getSafeUserId(),
                room: room.roomId,
                content: {
                    body: "hello",
                    url: "mxc://matrix.org/1234",
                    msgtype: "m.file",
                },
                event: true,
            });
            filePanel!.addEncryptedLiveEvent(event);

            expect(timelineSet.getLiveTimeline().getEvents()).toContain(event);
        });
    });
});
