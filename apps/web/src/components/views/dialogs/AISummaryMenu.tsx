/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useState } from "react";
import { IconButton, Menu, MenuItem } from "@vector-im/compound-web";
import AiIcon from "@vector-im/compound-design-tokens/assets/web/icons/ai";
import { type Room } from "matrix-js-sdk/src/matrix";

import { _t } from "../../../languageHandler";
import Modal from "../../../Modal";
import AIRoomSummaryDialog from "./AIRoomSummaryDialog";
import AIMeetingNotesDialog from "./AIMeetingNotesDialog";

export interface AISummaryMenuProps {
    room: Room;
}

/**
 * 房间头部菜单中的 AI 入口：提供“总结房间”与“会议纪要”，两者都只在用户点击后打开对话框，
 * 不会自动发送任何内容。
 */
export function AISummaryMenu({ room }: AISummaryMenuProps): JSX.Element {
    const [open, setOpen] = useState(false);
    const label = _t("neboer|summarize|menu_label");

    const openRoomSummary = (): void => {
        setOpen(false);
        Modal.createDialog(AIRoomSummaryDialog, { room });
    };

    const openMeetingNotes = (): void => {
        setOpen(false);
        Modal.createDialog(AIMeetingNotesDialog, {});
    };

    return (
        <Menu
            open={open}
            onOpenChange={setOpen}
            title={label}
            trigger={
                <IconButton
                    tooltip={label}
                    aria-label={label}
                    data-testid="ai-summary-menu-button"
                    onClick={(event) => {
                        event.stopPropagation();
                    }}
                >
                    <AiIcon />
                </IconButton>
            }
            side="left"
            align="start"
        >
            <MenuItem
                label={_t("neboer|summarize|room_action")}
                aria-label={_t("neboer|summarize|room_action")}
                Icon={AiIcon}
                onSelect={openRoomSummary}
                onClick={(event) => {
                    event.stopPropagation();
                }}
            />
            <MenuItem
                label={_t("neboer|summarize|meeting_action")}
                aria-label={_t("neboer|summarize|meeting_action")}
                Icon={AiIcon}
                onSelect={openMeetingNotes}
                onClick={(event) => {
                    event.stopPropagation();
                }}
            />
        </Menu>
    );
}
