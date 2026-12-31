/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { render, screen } from "test-utils-rtl";
import userEvent from "@testing-library/user-event";
import { type MatrixClient, PendingEventOrdering, Room } from "matrix-js-sdk/src/matrix";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stubClient } from "test-utils";

import { _t } from "../../../languageHandler";
import Modal from "../../../Modal";
import { MatrixClientPeg } from "../../../MatrixClientPeg";
import AIRoomSummaryDialog from "./AIRoomSummaryDialog";
import AIMeetingNotesDialog from "./AIMeetingNotesDialog";
import { AISummaryMenu } from "./AISummaryMenu";

describe("AISummaryMenu", () => {
    let room: Room;

    beforeEach(() => {
        vi.clearAllMocks();
        stubClient();
        const client = vi.mocked(MatrixClientPeg.safeGet()) as MatrixClient;
        room = new Room("!room:example.org", client, client.getUserId() ?? "", {
            pendingEventOrdering: PendingEventOrdering.Detached,
        });
    });

    it("opens the room summary and meeting notes dialogs from the menu", async () => {
        const createDialogSpy = vi.spyOn(Modal, "createDialog").mockImplementation(() => ({}) as never);
        render(<AISummaryMenu room={room} />);

        const button = screen.getByTestId("ai-summary-menu-button");
        expect(button).toHaveAccessibleName(_t("neboer|summarize|menu_label"));
        expect(createDialogSpy).not.toHaveBeenCalled();

        await userEvent.click(button);
        await userEvent.click(await screen.findByRole("menuitem", { name: _t("neboer|summarize|room_action") }));
        expect(createDialogSpy).toHaveBeenCalledWith(AIRoomSummaryDialog, { room });

        await userEvent.click(button);
        await userEvent.click(await screen.findByRole("menuitem", { name: _t("neboer|summarize|meeting_action") }));
        expect(createDialogSpy).toHaveBeenCalledWith(AIMeetingNotesDialog, {});
        createDialogSpy.mockRestore();
    });
});
