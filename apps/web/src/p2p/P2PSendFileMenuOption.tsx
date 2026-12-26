/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX } from "react";
import { AttachmentIcon } from "@vector-im/compound-design-tokens/assets/web/icons";

import { MatrixClientPeg } from "../MatrixClientPeg";
import { IconizedContextMenuOption } from "../components/views/context_menus/IconizedContextMenu";
import { _t } from "../languageHandler";
import { fileTransferManager } from "./FileTransferManager";
import { isP2PTransferRoom } from "./protocol";

export interface P2PSendFileMenuOptionProps {
    roomId: string;
    closeMenu: () => void;
}

/**
 * 消息右键菜单中的「发送文件（P2P）」选项。
 * 仅在已加密的 1:1 房间中渲染。
 */
export const P2PSendFileMenuOption: React.FC<P2PSendFileMenuOptionProps> = ({
    roomId,
    closeMenu,
}): JSX.Element | null => {
    const matrixClient = MatrixClientPeg.get();
    const room = matrixClient?.getRoom(roomId);
    if (!isP2PTransferRoom(room)) return null;

    const handleClick = (): void => {
        // 先关闭右键菜单，再打开文件选择器
        closeMenu();
        const input = document.createElement("input");
        input.type = "file";
        input.style.display = "none";

        const cleanup = (): void => {
            input.remove();
        };

        input.addEventListener("change", () => {
            const file = input.files?.[0];
            cleanup();
            if (!file) return;
            void fileTransferManager.startSend(roomId, file);
        });
        input.addEventListener("cancel", cleanup);

        document.body.appendChild(input);
        input.click();
    };

    return (
        <IconizedContextMenuOption onClick={handleClick} label={_t("neboer|p2p|send_file")} icon={<AttachmentIcon />} />
    );
};

export default P2PSendFileMenuOption;
